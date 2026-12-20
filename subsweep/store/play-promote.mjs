// Promotes an Android build already on a Play track (e.g. internal) to
// another track (e.g. production) through the Play Developer API, with the
// same service-account key the mobile workflow uploads with. Config:
// play-promote.json. Prints track state only, never the key.
import crypto from 'node:crypto';
import fs from 'node:fs';

const PKG = 'au.com.subsweep.app';
const cfg = JSON.parse(fs.readFileSync(new URL('./play-promote.json', import.meta.url)));
const sa = JSON.parse(process.env.PLAY_SERVICE_ACCOUNT_JSON || '{}');
if (!sa.client_email || !sa.private_key) throw new Error('PLAY_SERVICE_ACCOUNT_JSON is missing or not a service-account key');

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  })}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` })
  });
  const json = await res.json();
  if (!json.access_token) throw new Error(`token: ${res.status} ${json.error || ''} ${json.error_description || ''}`);
  return json.access_token;
}

const token = await accessToken();
const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PKG}`;
async function api(method, path, body) {
  const res = await fetch(base + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${json.error?.message || text}`);
  return json;
}
const show = (t) => (t.releases || []).map((r) => `${r.name || '?'} [${(r.versionCodes || []).join(',')}] ${r.status}`).join('; ') || 'empty';

const edit = await api('POST', '/edits', {});
const e = `/edits/${edit.id}`;
const from = await api('GET', `${e}/tracks/${cfg.from}`);
const to = await api('GET', `${e}/tracks/${cfg.to}`).catch(() => ({}));
console.log(`${cfg.from}: ${show(from)}`);
console.log(`${cfg.to} before: ${show(to)}`);
const code = String(cfg.versionCode);
const src = (from.releases || []).find((r) => (r.versionCodes || []).includes(code));
if (!src) throw new Error(`version code ${code} is not on the ${cfg.from} track`);

// Release notes in every language the listing has.
const listings = await api('GET', `${e}/listings`);
const langs = (listings.listings || []).map((l) => l.language);
console.log(`listing languages: ${langs.join(', ') || 'none'}`);
const release = { name: src.name || code, versionCodes: [code], status: cfg.status };
if (cfg.releaseNotes && langs.length) release.releaseNotes = langs.map((language) => ({ language, text: cfg.releaseNotes }));

await api('PUT', `${e}/tracks/${cfg.to}`, { track: cfg.to, releases: [release] });
const done = await api('POST', `${e}:commit`);
console.log(`committed edit ${done.id}`);
console.log(`${cfg.to} after: ${show(await api('GET', `/edits/${(await api('POST', '/edits', {})).id}/tracks/${cfg.to}`))}`);
