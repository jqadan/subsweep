// Go-live check for the Fiskil integration. Fiskil's docs do not publish the
// transaction schema, so lib/fiskil.js maps it from the CDR banking standard;
// this confirms that against Fiskil's real API before customers use it.
//
// Prints field NAMES and types only — never values — for the first consent,
// account and transaction it can see, then runs one transaction through the
// mapper and reports whether it produced a date, an amount and a
// description. Run by .github/workflows/fiskil-check.yml when
// store/fiskil-check.json changes; needs the FISKIL_CLIENT_ID and
// FISKIL_CLIENT_SECRET GitHub secrets and an end user who has consented
// (connect a test bank once in the app first).
import { mapTransaction } from '../lib/fiskil.js';

const base = (process.env.FISKIL_API_BASE || 'https://api.fiskil.com/v1').replace(/\/+$/, '');
const shape = (o) => o && typeof o === 'object'
  ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? shape(v) : typeof v]))
  : typeof o;

async function main() {
  if (!process.env.FISKIL_CLIENT_ID || !process.env.FISKIL_CLIENT_SECRET) {
    console.log('::warning::FISKIL_CLIENT_ID / FISKIL_CLIENT_SECRET are not in GitHub secrets yet — nothing to check.');
    return;
  }
  const t = await fetch(`${base}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.FISKIL_CLIENT_ID, client_secret: process.env.FISKIL_CLIENT_SECRET })
  });
  const tj = await t.json().catch(() => ({}));
  console.log(`token: HTTP ${t.status}; response fields: ${JSON.stringify(shape(tj))}`.replace(/"(token|access_token)":"string"/g, '"$1":"string (hidden)"'));
  const token = tj.token || tj.access_token;
  if (!token) throw new Error('no token — check the API key');
  const get = async (path) => {
    const r = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };

  const users = await get('/end-users');
  const list = users.json.end_users || users.json.items || (Array.isArray(users.json) ? users.json : []);
  console.log(`end users: HTTP ${users.status}; ${list.length} found; first: ${JSON.stringify(shape(list[0]))}`);
  for (const u of list) {
    const id = u.end_user_id || u.id;
    const consents = await get(`/consent?end_user_id=${encodeURIComponent(id)}&active=true`);
    if (!(consents.json.consents || []).length) continue;
    console.log(`consent fields: ${JSON.stringify(shape(consents.json.consents[0]))}`);
    const accounts = await get(`/banking/accounts?end_user_id=${encodeURIComponent(id)}&page[size]=5`);
    console.log(`account fields (HTTP ${accounts.status}): ${JSON.stringify(shape((accounts.json.accounts || [])[0]))}`);
    const txns = await get(`/banking/transactions?end_user_id=${encodeURIComponent(id)}&page[size]=5`);
    const first = (txns.json.transactions || [])[0];
    console.log(`transaction fields (HTTP ${txns.status}): ${JSON.stringify(shape(first))}`);
    console.log(`pagination links: ${JSON.stringify(shape(txns.json.links))}`);
    const mapped = first && mapTransaction(first);
    console.log(mapped
      ? `mapper: OK — date ${mapped.date ? 'yes' : 'no'}, amount ${typeof mapped.amount}, description ${mapped.description ? 'yes' : 'EMPTY'}`
      : '::error::mapper could not read this transaction — lib/fiskil.js mapTransaction needs these field names');
    return;
  }
  console.log('::warning::no end user with an active consent yet — connect a test bank in the app, then run this again.');
}
main().catch((err) => { console.error(`FAILED: ${err.message}`); process.exit(1); });
