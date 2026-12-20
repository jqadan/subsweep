// Fiskil (Australian CDR / open banking) integration, "Fiskil Link" plan:
// Fiskil-hosted consent, pay-as-you-go per monthly active consent.
//
// Railway variables:
//   FISKIL_CLIENT_ID, FISKIL_CLIENT_SECRET   API key from the Fiskil Console
//                                            (Settings → API Keys, all scopes)
//   FISKIL_LIVE=true    once Fiskil has approved production access; until then
//                       the app shows bank connect as "coming soon"
//   FISKIL_API_BASE     optional, defaults to https://api.fiskil.com/v1
//
// Flow: token → end user (one per SubSweep account) → auth session → the
// person consents on Fiskil's hosted page (auth_url) → we read consents,
// accounts and transactions with end_user_id.
//
// Every active consent costs money each month, so bank connection is a Pro
// feature with this provider (lib/bank.js), and consents are revoked when Pro
// ends (lib/monitor.js) or the account is deleted.

const base = () => (process.env.FISKIL_API_BASE || 'https://api.fiskil.com/v1').replace(/\/+$/, '');

export function fiskilEnabled() {
  return Boolean(process.env.FISKIL_CLIENT_ID && process.env.FISKIL_CLIENT_SECRET);
}

export function fiskilLive() {
  return /^(1|true|yes)$/i.test(process.env.FISKIL_LIVE || '');
}

let cachedToken = null; // { token, expiresAt }

async function token() {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  const res = await fetch(`${base()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: process.env.FISKIL_CLIENT_ID, client_secret: process.env.FISKIL_CLIENT_SECRET })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !(json.token || json.access_token)) throw new Error(`Fiskil token failed (${res.status})`);
  // The docs do not state a lifetime; honour one if given, else renew after
  // ten minutes, well inside any plausible expiry.
  const seconds = Number(json.expires_in) > 120 ? Number(json.expires_in) - 60 : 600;
  cachedToken = { token: json.token || json.access_token, expiresAt: Date.now() + seconds * 1000 };
  return cachedToken.token;
}

async function api(method, path, body, { allow404 = false } = {}) {
  const url = /^https?:/.test(path) ? path : `${base()}${path}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 401) cachedToken = null; // next call fetches a fresh token
  if (allow404 && res.status === 404) return null;
  if (res.status === 204) return {};
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.message || json?.error || `Fiskil ${method} ${path.split('?')[0]} failed (${res.status})`);
  return json;
}

const q = (params) => Object.entries(params)
  .filter(([, v]) => v != null && v !== '')
  .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

// Follows Fiskil's cursor pagination: links.next may be a full URL, a path,
// or absent, in which case a page[after] cursor in links is used.
async function allPages(path, key, maxPages = 20) {
  const out = [];
  let next = path;
  for (let i = 0; i < maxPages && next; i++) {
    const json = await api('GET', next);
    const items = json[key] || [];
    out.push(...items);
    const link = json.links?.next;
    if (link) next = /^https?:/.test(link) ? link : link.startsWith('/') ? link.replace(/^\/v\d+/, '') : null;
    else next = null;
    if (!items.length) next = null;
  }
  return out;
}

// ---------- the interface lib/bank.js uses (same shape as lib/basiq.js) ----------

export async function createEndUser(email) {
  const json = await api('POST', '/end-users', { email });
  const id = json.end_user_id || json.id;
  if (!id) throw new Error('Fiskil did not return an end user id');
  return { id };
}

// The hosted consent page. redirect_uri / cancel_uri are required for the
// redirect flow; both land on small "return to SubSweep" pages, while the
// app itself learns the outcome by polling /api/bank/sync.
export async function consentUrl(endUserId, { baseUrl }) {
  const json = await api('POST', '/auth/session', {
    end_user_id: endUserId,
    redirect_uri: `${baseUrl}/bank/done`,
    cancel_uri: `${baseUrl}/bank/cancelled`
  });
  if (!json.auth_url) throw new Error('Fiskil did not return a consent link');
  return json.auth_url;
}

export async function getConnections(endUserId) {
  return allPages(`/consent?${q({ end_user_id: endUserId, active: 'true', 'page[size]': 100 })}`, 'consents', 5);
}

const arrangementOf = (c) => c.arrangement_id || c.cdr_arrangement_id || c.arrangementId || c.id;
const institutionOf = (x) =>
  x.institution_name || x.institution?.name || x.data_holder_name || x.brand_name || x.institution_id || null;

// One line per bank, for the "connected to X" UI.
export async function getConnectionSummaries(endUserId) {
  const consents = await getConnections(endUserId);
  if (!consents.length) return [];
  let names = consents.map(institutionOf).filter(Boolean);
  if (!names.length) {
    // Consents may not name the bank; accounts usually do.
    const accounts = await allPages(`/banking/accounts?${q({ end_user_id: endUserId, 'page[size]': 100 })}`, 'accounts', 2);
    names = accounts.map(institutionOf).filter(Boolean);
  }
  const unique = [...new Set(names.length ? names : ['your bank'])];
  return unique.map((institution, i) => ({
    id: arrangementOf(consents[i] || consents[0]),
    status: 'active',
    institution,
    lastUsed: consents[i]?.created_at || null
  }));
}

// Revokes every active consent: the person stops sharing, and we stop paying.
export async function deleteAllConnections(endUserId) {
  const consents = await getConnections(endUserId);
  for (const c of consents) {
    const id = arrangementOf(c);
    if (id) await api('DELETE', `/consent/${encodeURIComponent(id)}`, null, { allow404: true });
  }
  return consents.length;
}

// Keeps the oldest `max` consents and revokes the rest, so opening several
// consent tabs at once cannot run past the per-account bank limit.
export async function trimConnections(endUserId, max) {
  const consents = await getConnections(endUserId);
  if (consents.length <= max) return 0;
  const byAge = [...consents].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const extra = byAge.slice(max);
  for (const c of extra) {
    const id = arrangementOf(c);
    if (id) await api('DELETE', `/consent/${encodeURIComponent(id)}`, null, { allow404: true });
  }
  return extra.length;
}

// Account deletion: revoke, then remove Fiskil's record of the person.
export async function forgetEndUser(endUserId) {
  await deleteAllConnections(endUserId).catch(() => {});
  await api('DELETE', `/end-users/${encodeURIComponent(endUserId)}`, null, { allow404: true });
}

// Twelve months of transactions — enough to catch yearly subscriptions —
// mapped to the CSV parser's shape: negative amount = money out.
//
// Field names follow the Consumer Data Right banking standard Fiskil
// implements (amount negative for money out, description, posting /
// execution / value datetimes), in either snake_case or camelCase. Fiskil's
// docs do not publish TransactionV2, so the shapes tolerated here are
// deliberately broad; store/fiskil-check.mjs prints a real record to confirm
// them before go-live.
export function mapTransaction(t) {
  const raw = t.amount && typeof t.amount === 'object' ? (t.amount.amount ?? t.amount.value) : t.amount;
  let amount = Number(raw);
  if (!Number.isFinite(amount)) return null;
  const indicator = String(t.credit_debit_indicator || t.creditDebitIndicator || t.direction || '').toLowerCase();
  if (amount > 0 && ['debit', 'dr', 'outgoing'].includes(indicator)) amount = -amount;
  if (amount < 0 && ['credit', 'cr', 'incoming'].includes(indicator)) amount = -amount;
  const when = t.posting_date_time || t.postingDateTime || t.execution_date_time || t.executionDateTime ||
    t.value_date_time || t.valueDateTime || t.posted_at || t.date;
  const date = new Date(when);
  if (Number.isNaN(date.getTime())) return null;
  const description = [t.merchant_name || t.merchantName, t.description].filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i).join(' ') || t.reference || '';
  return { date, description, amount };
}

export async function getTransactions(endUserId, { months = 12 } = {}) {
  const from = new Date(Date.now() - months * 31 * 86400000).toISOString();
  const rows = await allPages(`/banking/transactions?${q({ end_user_id: endUserId, from, 'page[size]': 1000 })}`, 'transactions', 20);
  return rows.map(mapTransaction).filter(Boolean);
}
