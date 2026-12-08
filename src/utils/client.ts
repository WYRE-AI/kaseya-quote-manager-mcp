import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { KaseyaQuoteManagerClient } from '@wyre-technology/node-kaseya-quote-manager';
import { withRequestRetry } from './rate-limit.js';

export interface Credentials { apiKey: string; }

// Request-scoped credential store. In gateway mode the HTTP layer runs each
// request inside runWithCredentials({apiKey}); getCredentials() reads it.
// Falls back to process.env for stdio/single-tenant mode.
const credStore = new AsyncLocalStorage<Credentials>();

export function runWithCredentials<T>(creds: Credentials, fn: () => T): T {
  return credStore.run(creds, fn);
}

export function getCredentials(): Credentials | null {
  const scoped = credStore.getStore();
  if (scoped?.apiKey) return scoped;
  const apiKey = process.env.KASEYA_QUOTE_MANAGER_API_KEY;
  if (!apiKey) return null;
  return { apiKey };
}

// One client per API key for the life of the process. The vendor limit
// (60 requests/minute) is per API key, and each client has its own 60/min
// limiter, so building a client per call would start every call with an empty
// limiter. Reusing the client for a key makes its limiter count every request
// made with that key, across tool calls and retries. Different keys (tenants in
// gateway mode) never share a client. Entries are keyed by a hash of the API key
// and the least recently used one is dropped past MAX_CACHED_CLIENTS.
const MAX_CACHED_CLIENTS = 256;
const clients = new Map<string, KaseyaQuoteManagerClient>();

function clientFor(apiKey: string): KaseyaQuoteManagerClient {
  const id = createHash('sha256').update(apiKey).digest('hex');
  let client = clients.get(id);
  if (client) {
    clients.delete(id);
  } else {
    // maxRetries: 0 - withRequestRetry (rate-limit.ts) retries each request with a bound instead.
    client = withRequestRetry(new KaseyaQuoteManagerClient({ apiKey, maxRetries: 0 }));
    if (clients.size >= MAX_CACHED_CLIENTS) clients.delete(clients.keys().next().value as string);
  }
  clients.set(id, client);
  return client;
}

// Returns the client for the request-scoped (or env) credentials. Each vendor
// request made through it is retried on its own (withRequestRetry); the tool
// handler as a whole is never re-run.
export function getClient(): KaseyaQuoteManagerClient {
  const creds = getCredentials();
  if (!creds) {
    throw new Error('No Kaseya Quote Manager credentials configured. Set KASEYA_QUOTE_MANAGER_API_KEY.');
  }
  return clientFor(creds.apiKey);
}
