// Bounded retry for rate-limited and failed upstream requests.
//
// The Kaseya Quote Manager API allows 60 requests/minute and 20,000/day per key.
// The client library would retry a 429 up to 3 times, waiting the full
// Retry-After each time (60 s when the header is missing), so one tool call
// could hang for minutes. The client is built with maxRetries: 0 and this
// wrapper retries instead, with a hard bound:
//
// - A 429, a 5xx or a network failure is retried at most twice.
// - A 429 waits for its Retry-After. A Retry-After longer than 10 s is not
//   waited for: the error is returned at once with that wait time.
// - 5xx and network failures wait 1 s, then 2 s, with jitter.
// - Each wait is capped at 10 s and the total wait at 20 s per tool call.
//
// The retry applies to each vendor request on its own (withRequestRetry wraps
// every client method), not to the whole tool handler. A tool that makes
// several requests, such as kqm_quote_full, therefore repeats only the request
// that failed, never the ones that already succeeded. The 20 s total is shared
// by all requests in one tool call (runWithRetryBudget), so a call with many
// requests still waits at most 20 s in all.
//
// When it gives up on a 429, the error says how long to wait:
// "Kaseya Quote Manager rate-limited the request (HTTP 429). Try again in N s."
// and the tool result also carries
// structuredContent: { error_type: "rate_limited", retry_after_seconds: N },
// with the same N, at least 1.
//
// SAFETY: retrying (on a 429, a 5xx or a network failure) is only safe because
// every tool on this server is read-only, so repeating a request cannot
// duplicate a write. A 5xx or a dropped connection may arrive after the
// upstream has already applied a request. getClient() wraps every client
// method in this retry, so if a write tool is ever added, its write must not
// go through that client: give it its own policy (for example, no retry, or
// retry only a 429 that the API guarantees was not applied).

import { AsyncLocalStorage } from 'node:async_hooks';

export const MAX_RETRIES = 2;
export const MAX_WAIT_MS = 10_000;
export const MAX_TOTAL_WAIT_MS = 20_000;
export const DEFAULT_RETRY_AFTER_S = 60;

export class KqmRateLimitedError extends Error {
  /** Whole seconds to wait, at least 1, so a Retry-After of 0 never says "Try again in 0 s.". */
  public readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
    super(`Kaseya Quote Manager rate-limited the request (HTTP 429). Try again in ${seconds} s.`);
    this.name = 'KqmRateLimitedError';
    this.retryAfterSeconds = seconds;
  }
}

/**
 * The MCP tool result for a failed tool call. A KqmRateLimitedError also gets
 * structuredContent with the same wait as the text, so a client can back off
 * without parsing the message.
 */
export function toolErrorResult(error: unknown, text?: string) {
  const message = error instanceof Error ? error.message : String(error);
  const result = {
    content: [{ type: 'text' as const, text: text ?? `Error: ${message}` }],
    isError: true as const,
  };
  if (error instanceof KqmRateLimitedError) {
    return {
      ...result,
      structuredContent: { error_type: 'rate_limited', retry_after_seconds: error.retryAfterSeconds },
    };
  }
  return result;
}

interface ErrorWithStatus {
  statusCode?: unknown;
  retryAfter?: unknown;
}

function statusOf(err: unknown): number | undefined {
  const code = (err as ErrorWithStatus | null)?.statusCode;
  return typeof code === 'number' ? code : undefined;
}

/** Seconds from a 429 error, or the 60 s default when it has no usable value. */
export function retryAfterSeconds(err: unknown): number {
  const value = (err as ErrorWithStatus | null)?.retryAfter;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.ceil(value);
  return DEFAULT_RETRY_AFTER_S;
}

function isNetworkFailure(err: unknown): boolean {
  return err instanceof TypeError && statusOf(err) === undefined;
}

/** Milliseconds already spent waiting in one tool call. */
export interface RetryBudget {
  waitedMs: number;
}

const budgetStore = new AsyncLocalStorage<RetryBudget>();

/**
 * Runs one tool call with one retry budget: every request made inside `fn`
 * shares the MAX_TOTAL_WAIT_MS total wait.
 */
export function runWithRetryBudget<T>(fn: () => Promise<T>): Promise<T> {
  return budgetStore.run({ waitedMs: 0 }, fn);
}

export interface RetryOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Defaults to the budget of the current tool call, or a new one outside a call. */
  budget?: RetryBudget;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withRateLimitRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const budget = options.budget ?? budgetStore.getStore() ?? { waitedMs: 0 };

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = statusOf(err);
      const rateLimited = status === 429;
      const transient = rateLimited || (status !== undefined && status >= 500) || isNetworkFailure(err);
      if (!transient) throw err;

      let waitMs: number;
      if (rateLimited) {
        const seconds = retryAfterSeconds(err);
        waitMs = seconds * 1000;
        if (attempt >= MAX_RETRIES || waitMs > MAX_WAIT_MS || budget.waitedMs + waitMs > MAX_TOTAL_WAIT_MS) {
          throw new KqmRateLimitedError(seconds);
        }
      } else {
        const base = 1000 * 2 ** attempt;
        waitMs = Math.min(MAX_WAIT_MS, Math.round(base + base * 0.25 * random()));
        if (attempt >= MAX_RETRIES || budget.waitedMs + waitMs > MAX_TOTAL_WAIT_MS) throw err;
      }

      budget.waitedMs += waitMs;
      await sleep(waitMs);
    }
  }
}

/**
 * Wraps a client so that each method of each resource (`client.quotes.get`,
 * `client.quoteLines.list`, ...) goes through withRateLimitRetry on its own.
 * Every attempt, retries included, calls the original client, so that client's
 * rate limiter counts it.
 */
export function withRequestRetry<C extends object>(client: C, options: RetryOptions = {}): C {
  const resources = new Map<PropertyKey, unknown>();
  return new Proxy(client, {
    get(target, prop) {
      const resource: unknown = Reflect.get(target, prop);
      if (resource === null || typeof resource !== 'object') return resource;
      let wrapped = resources.get(prop);
      if (!wrapped) {
        wrapped = new Proxy(resource, {
          get(res, method) {
            const value: unknown = Reflect.get(res, method);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) =>
              withRateLimitRetry(() => (value as (...a: unknown[]) => Promise<unknown>).apply(res, args), options);
          },
        });
        resources.set(prop, wrapped);
      }
      return wrapped;
    },
  });
}
