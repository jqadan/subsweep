// The bank-connection provider, chosen by which keys are set: Fiskil when
// FISKIL_CLIENT_ID/SECRET exist, otherwise Basiq when BASIQ_API_KEY does.
// The server and monitoring talk to this module only, so switching provider
// is a matter of Railway variables.
import * as basiq from './basiq.js';
import * as fiskil from './fiskil.js';

export function provider() {
  if (fiskil.fiskilEnabled()) return 'fiskil';
  if (basiq.basiqEnabled()) return 'basiq';
  return null;
}

export const enabled = () => Boolean(provider());
export const live = () =>
  provider() === 'fiskil' ? fiskil.fiskilLive() : provider() === 'basiq' ? basiq.basiqLive() : false;

// Fiskil charges for every active consent every month, so connecting a bank
// is a Pro feature with it. Basiq was never live, so it keeps the old rule.
export const requiresPro = () => provider() === 'fiskil';

// Provider ids saved on an account (the basiq_user_id column) carry a prefix
// for Fiskil, so switching provider never sends one provider's id to the
// other: an id from the wrong provider simply reads as "no connection yet".
export function ownId(stored) {
  if (!stored) return null;
  const s = String(stored);
  if (provider() === 'fiskil') return s.startsWith('fiskil:') ? s.slice(7) : null;
  return s.startsWith('fiskil:') ? null : s;
}
export const storedId = (id) => (provider() === 'fiskil' ? `fiskil:${id}` : id);

export async function createUser(email) {
  return provider() === 'fiskil' ? fiskil.createEndUser(email) : basiq.createUser(email);
}

export async function consentUrl(id, { baseUrl }) {
  if (provider() === 'fiskil') return fiskil.consentUrl(id, { baseUrl });
  return `https://consent.basiq.io/home?token=${encodeURIComponent(await basiq.clientToken(id))}`;
}

const impl = () => (provider() === 'fiskil' ? fiskil : basiq);
export const getConnections = (id) => impl().getConnections(id);
export const getConnectionSummaries = (id) => impl().getConnectionSummaries(id);
export const deleteAllConnections = (id) => impl().deleteAllConnections(id);
export const getTransactions = (id) => impl().getTransactions(id);

// Each Fiskil consent is billed monthly, so an account may link at most this
// many banks (BANK_MAX_CONNECTIONS, default 2). Basiq has no limit here.
export function maxConnections() {
  if (provider() !== 'fiskil') return Infinity;
  const n = parseInt(process.env.BANK_MAX_CONNECTIONS, 10);
  return n > 0 ? n : 2;
}
export async function enforceLimit(id) {
  return provider() === 'fiskil' ? fiskil.trimConnections(id, maxConnections()) : 0;
}

// Account deletion: everything the provider holds about the person goes.
export async function forgetUser(id) {
  if (provider() === 'fiskil') return fiskil.forgetEndUser(id);
  return basiq.deleteAllConnections(id);
}

export const providerName = () => (provider() === 'fiskil' ? 'Fiskil' : provider() === 'basiq' ? 'Basiq' : null);
