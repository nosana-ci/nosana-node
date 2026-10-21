import { afterEach, describe, expect, it, vi } from 'vitest';

import { retrieveJobDefinitionWithRetry } from '../retrieveJobDefinition.js';

describe('job definition retrieval', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retries with a short backoff after a transient IPFS failure', async () => {
    vi.useFakeTimers();
    const jobDefinition = { version: '0.1' } as any;
    const retrieve = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary gateway failure'))
      .mockResolvedValue(jobDefinition);

    const result = retrieveJobDefinitionWithRetry(retrieve, 'ipfs-hash');

    expect(retrieve).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(retrieve).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toBe(jobDefinition);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  it('keeps a final recovery attempt at the original 20-second point', async () => {
    vi.useFakeTimers();
    const error = new Error('gateway unavailable');
    const retrieve = vi.fn().mockRejectedValue(error);

    const result = retrieveJobDefinitionWithRetry(retrieve, 'ipfs-hash');
    const rejection = expect(result).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(retrieve).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);

    await rejection;
    expect(retrieve).toHaveBeenCalledTimes(4);
  });
});
