import { describe, it, expect, vi } from 'vitest';
import { RateLimitError, ServerError, NotFoundError } from '@wyre-technology/node-kaseya-quote-manager';
import {
  withRateLimitRetry,
  retryAfterSeconds,
  KqmRateLimitedError,
  MAX_TOTAL_WAIT_MS,
  toolErrorResult,
  runWithRetryBudget,
  withRequestRetry,
} from '../utils/rate-limit.js';

function recorder() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => { waits.push(ms); }, random: () => 0 };
}

const rateLimited = (retryAfter: number) => new RateLimitError('Rate limit exceeded', retryAfter, {});

describe('retryAfterSeconds', () => {
  it('uses the error retryAfter, rounded up', () => {
    expect(retryAfterSeconds(rateLimited(3))).toBe(3);
    expect(retryAfterSeconds({ statusCode: 429, retryAfter: 2.2 })).toBe(3);
  });

  it('defaults to 60 s when the value is missing or unusable', () => {
    expect(retryAfterSeconds({ statusCode: 429 })).toBe(60);
    expect(retryAfterSeconds({ statusCode: 429, retryAfter: Number.NaN })).toBe(60);
    expect(retryAfterSeconds({ statusCode: 429, retryAfter: -1 })).toBe(60);
  });
});

describe('withRateLimitRetry', () => {
  it('returns the first result without waiting', async () => {
    const r = recorder();
    await expect(withRateLimitRetry(async () => 'ok', r)).resolves.toBe('ok');
    expect(r.waits).toEqual([]);
  });

  it('retries a 429 after its Retry-After, then succeeds', async () => {
    const r = recorder();
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimited(2))
      .mockResolvedValueOnce('ok');
    await expect(withRateLimitRetry(fn, r)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(r.waits).toEqual([2000]);
  });

  it('gives up after two retries and says how long to wait', async () => {
    const r = recorder();
    const fn = vi.fn().mockRejectedValue(rateLimited(5));
    const err = (await withRateLimitRetry(fn, r).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(KqmRateLimitedError);
    expect(err.message).toBe(
      'Kaseya Quote Manager rate-limited the request (HTTP 429). Try again in 5 s.',
    );
    expect(fn).toHaveBeenCalledTimes(3);
    expect(r.waits).toEqual([5000, 5000]);
  });

  it('does not wait for a Retry-After over 10 s', async () => {
    const r = recorder();
    const fn = vi.fn().mockRejectedValue(rateLimited(60));
    const err = (await withRateLimitRetry(fn, r).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('Try again in 60 s.');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(r.waits).toEqual([]);
  });

  it('keeps the total wait within 20 s', async () => {
    const r = recorder();
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimited(10))
      .mockRejectedValueOnce(rateLimited(10))
      .mockRejectedValueOnce(rateLimited(10))
      .mockResolvedValue('late');
    const err = (await withRateLimitRetry(fn, r).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(KqmRateLimitedError);
    expect(r.waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(MAX_TOTAL_WAIT_MS);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('stops before a wait that would pass the 20 s total', async () => {
    const r = recorder();
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimited(9))
      .mockRejectedValueOnce(rateLimited(9))
      .mockRejectedValueOnce(rateLimited(9));
    const err = (await withRateLimitRetry(fn, r).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(KqmRateLimitedError);
    expect(r.waits).toEqual([9000, 9000]);
  });

  it('retries a 5xx with 1 s then 2 s backoff and rethrows it', async () => {
    const r = recorder();
    const fail = new ServerError('Server error: 502', {});
    const fn = vi.fn().mockRejectedValue(fail);
    await expect(withRateLimitRetry(fn, r)).rejects.toBe(fail);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(r.waits).toEqual([1000, 2000]);
  });

  it('retries a network failure', async () => {
    const r = recorder();
    const fn = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce('ok');
    await expect(withRateLimitRetry(fn, r)).resolves.toBe('ok');
    expect(r.waits).toEqual([1000]);
  });

  it('adds at most 25% jitter to the backoff', async () => {
    const waits: number[] = [];
    const fn = vi.fn().mockRejectedValue(new ServerError('Server error: 500', {}));
    await withRateLimitRetry(fn, { sleep: async (ms) => { waits.push(ms); }, random: () => 0.999 }).catch(() => {});
    expect(waits[0]).toBeGreaterThan(1000);
    expect(waits[0]).toBeLessThanOrEqual(1250);
    expect(waits[1]).toBeLessThanOrEqual(2500);
  });

  it('does not retry other errors', async () => {
    const r = recorder();
    const notFound = new NotFoundError('Resource not found', {});
    const fn = vi.fn().mockRejectedValue(notFound);
    await expect(withRateLimitRetry(fn, r)).rejects.toBe(notFound);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(r.waits).toEqual([]);
  });
});

describe('KqmRateLimitedError', () => {
  it('clamps the wait to at least 1 s', () => {
    const err = new KqmRateLimitedError(0);
    expect(err.retryAfterSeconds).toBe(1);
    expect(err.message).toBe('Kaseya Quote Manager rate-limited the request (HTTP 429). Try again in 1 s.');
  });

  it('rounds a fractional wait up', () => {
    expect(new KqmRateLimitedError(2.2).retryAfterSeconds).toBe(3);
  });

  it('never says "Try again in 0 s." after a Retry-After of 0', async () => {
    const r = recorder();
    const fn = vi.fn().mockRejectedValue(rateLimited(0));
    const err = (await withRateLimitRetry(fn, r).catch((e: unknown) => e)) as KqmRateLimitedError;
    expect(err).toBeInstanceOf(KqmRateLimitedError);
    expect(err.retryAfterSeconds).toBe(1);
    expect(err.message).toContain('Try again in 1 s.');
  });
});

describe('toolErrorResult', () => {
  it('adds structuredContent with the same wait as the text on a 429', async () => {
    const r = recorder();
    const fn = vi.fn().mockRejectedValue(rateLimited(30));
    const err = await withRateLimitRetry(fn, r).catch((e: unknown) => e);
    const result = toolErrorResult(err);
    expect(result).toEqual({
      content: [{
        type: 'text',
        text: 'Error: Kaseya Quote Manager rate-limited the request (HTTP 429). Try again in 30 s.',
      }],
      isError: true,
      structuredContent: { error_type: 'rate_limited', retry_after_seconds: 30 },
    });
  });

  it('reports at least 1 s in both the text and structuredContent', () => {
    const result = toolErrorResult(new KqmRateLimitedError(0));
    expect(result.content[0].text).toContain('Try again in 1 s.');
    expect('structuredContent' in result && result.structuredContent).toEqual({
      error_type: 'rate_limited',
      retry_after_seconds: 1,
    });
  });

  it('uses the formatted text it is given, keeping structuredContent on a 429', () => {
    const limited = toolErrorResult(new KqmRateLimitedError(12), 'Error (HTTP 429): formatted');
    expect(limited.content[0].text).toBe('Error (HTTP 429): formatted');
    expect('structuredContent' in limited && limited.structuredContent).toEqual({
      error_type: 'rate_limited',
      retry_after_seconds: 12,
    });
    const other = toolErrorResult(new NotFoundError('Resource not found', {}), 'Error (HTTP 404): Resource not found');
    expect(other).toEqual({ content: [{ type: 'text', text: 'Error (HTTP 404): Resource not found' }], isError: true });
  });

  it('leaves other errors as text only', () => {
    const result = toolErrorResult(new NotFoundError('Resource not found', {}));
    expect(result).toEqual({
      content: [{ type: 'text', text: 'Error: Resource not found' }],
      isError: true,
    });
    expect('structuredContent' in result).toBe(false);
  });
});

describe('per-call retry budget', () => {
  it('shares the 20 s total wait across all requests in one tool call', async () => {
    const r = recorder();
    const err = await runWithRetryBudget(async () => {
      // First request: waits 9 s, then succeeds.
      const first = vi.fn().mockRejectedValueOnce(rateLimited(9)).mockResolvedValueOnce('ok');
      await withRateLimitRetry(first, r);
      // Second request: 9 s more fits (18 s), a further 9 s would pass 20 s.
      const second = vi.fn().mockRejectedValue(rateLimited(9));
      return withRateLimitRetry(second, r).catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(KqmRateLimitedError);
    expect(r.waits).toEqual([9000, 9000]);
  });

  it('gives each tool call its own budget', async () => {
    const r = recorder();
    for (let call = 0; call < 2; call++) {
      await runWithRetryBudget(() =>
        withRateLimitRetry(vi.fn().mockRejectedValueOnce(rateLimited(9)).mockResolvedValueOnce('ok'), r));
    }
    expect(r.waits).toEqual([9000, 9000]);
  });
});

describe('withRequestRetry', () => {
  it('retries the failed request only, through the same client', async () => {
    const r = recorder();
    const raw = {
      quotes: { get: vi.fn().mockResolvedValue({ id: 1 }) },
      quoteLines: {
        list: vi.fn()
          .mockRejectedValueOnce(new ServerError('Server error: 503', {}))
          .mockResolvedValueOnce([{ id: 10 }]),
      },
    };
    const client = withRequestRetry(raw, r);
    await expect(client.quotes.get(1)).resolves.toEqual({ id: 1 });
    await expect(client.quoteLines.list({ quoteSectionID: 2 })).resolves.toEqual([{ id: 10 }]);
    expect(raw.quotes.get).toHaveBeenCalledTimes(1);
    expect(raw.quoteLines.list).toHaveBeenCalledTimes(2);
    expect(raw.quoteLines.list).toHaveBeenNthCalledWith(2, { quoteSectionID: 2 });
    expect(r.waits).toEqual([1000]);
  });

  it('calls methods with the original resource as this', async () => {
    const resource = {
      base: 'x',
      get(this: { base: string }, id: number) { return Promise.resolve(`${this.base}${id}`); },
    };
    const client = withRequestRetry({ quotes: resource });
    await expect(client.quotes.get(7)).resolves.toBe('x7');
  });

  it('passes errors that are not retried straight through', async () => {
    const notFound = new NotFoundError('Resource not found', {});
    const raw = { quotes: { get: vi.fn().mockRejectedValue(notFound) } };
    await expect(withRequestRetry(raw, recorder()).quotes.get(1)).rejects.toBe(notFound);
    expect(raw.quotes.get).toHaveBeenCalledTimes(1);
  });
});
