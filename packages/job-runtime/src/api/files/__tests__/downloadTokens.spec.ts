import { describe, expect, it } from 'vitest';

import { createDownloadTokenStore } from '../downloadTokens.js';

describe('createDownloadTokenStore', () => {
  it('issues single-use tokens scoped to one job and rejects replays or wrong jobs', () => {
    let now = 1_000_000;
    const store = createDownloadTokenStore({ ttlMs: 60_000, now: () => now });

    const { token, expiresAt } = store.issue({
      jobId: 'job-a',
      op: 'trainer',
      path: '/app/model.pt',
    });

    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(expiresAt).toBe(new Date(1_060_000).toISOString());

    // Wrong job cannot consume it (and still invalidates on attempt).
    const other = store.issue({ jobId: 'job-a', path: '/app/a.txt' });
    expect(store.consume(other.token, 'job-b')).toBeUndefined();
    expect(store.consume(other.token, 'job-a')).toBeUndefined();

    // Valid consume succeeds once, then replay fails.
    expect(store.consume(token, 'job-a')).toEqual({
      jobId: 'job-a',
      op: 'trainer',
      path: '/app/model.pt',
    });
    expect(store.consume(token, 'job-a')).toBeUndefined();
  });

  it('rejects expired tokens and bounds stored token count', () => {
    let now = 10_000;
    const store = createDownloadTokenStore({
      ttlMs: 5_000,
      maxTokens: 2,
      now: () => now,
    });

    const first = store.issue({ jobId: 'job-a', path: '/a' });
    const second = store.issue({ jobId: 'job-a', path: '/b' });
    const third = store.issue({ jobId: 'job-a', path: '/c' });

    // Oldest evicted when maxTokens is reached.
    expect(store.consume(first.token, 'job-a')).toBeUndefined();
    expect(store.consume(second.token, 'job-a')).toEqual({
      jobId: 'job-a',
      op: undefined,
      path: '/b',
    });

    now += 5_000;
    expect(store.consume(third.token, 'job-a')).toBeUndefined();
  });
});
