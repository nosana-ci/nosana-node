import { describe, expect, it, vi } from 'vitest';

const validateHeader = vi.fn(() => true);
const jobs = { get: vi.fn() };
const Client = vi.fn(function (this: Record<string, unknown>) {
  this.jobs = jobs;
  this.authorization = { validate: vi.fn(), validateHeader };
});

class KeyWallet {
  constructor(readonly payer: unknown) {}
}

vi.mock('@nosana/sdk', () => ({ Client, KeyWallet }));

const { cacheJobLookups, createJobRuntimeChain, servesOneJob } = await import(
  '../chain.js'
);

describe('createJobRuntimeChain', () => {
  it('builds an SDK client with a throwaway wallet on the given RPC', async () => {
    process.env.SOLANA_WALLET = 'the-node-wallet';
    const { chainJobs, auth } = createJobRuntimeChain(
      'devnet',
      'https://rpc.example',
    );

    expect(Client).toHaveBeenCalledWith('devnet', expect.any(KeyWallet), {
      solana: { network: 'https://rpc.example' },
    });
    // Never the environment's wallet.
    expect(Client.mock.calls[0][1]).not.toBe('the-node-wallet');
    delete process.env.SOLANA_WALLET;
    jobs.get.mockResolvedValue({ project: 'p' });
    await expect(chainJobs.get('job')).resolves.toEqual({ project: 'p' });
    expect(jobs.get).toHaveBeenCalledWith('job');

    // Validation is reachable without a wallet.
    const headers = { authorization: 'signed' };
    expect(auth.validateHeader(headers, {} as never)).toBe(true);
    expect(validateHeader).toHaveBeenCalledWith(headers, {});
  });

  it('keeps the network default RPC when none is given', () => {
    createJobRuntimeChain('mainnet');

    expect(Client).toHaveBeenLastCalledWith(
      'mainnet',
      expect.any(KeyWallet),
      undefined,
    );
  });
});

describe('cacheJobLookups', () => {
  const job = { project: 'owner', timeout: 60, node: 'node' };

  it('serves a job from one lookup for 30 s', async () => {
    let now = 1_000;
    const get = vi.fn(async () => job);
    const cached = cacheJobLookups({ get }, () => now);

    expect(await cached.get('job')).toBe(job);
    now += 29_999;
    expect(await cached.get('job')).toBe(job);
    expect(get).toHaveBeenCalledTimes(1);

    now += 1;
    expect(await cached.get('job')).toBe(job);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps neither a missing job nor a failed lookup', async () => {
    const get = vi
      .fn<(address: string) => Promise<typeof job | null>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockResolvedValue(job);
    const cached = cacheJobLookups({ get });

    expect(await cached.get('job')).toBeNull();
    await expect(cached.get('job')).rejects.toThrow('rpc down');
    expect(await cached.get('job')).toBe(job);
    expect(await cached.get('job')).toBe(job);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('caches per job address', async () => {
    const get = vi.fn(async (address: string) => ({ ...job, node: address }));
    const cached = cacheJobLookups({ get });

    expect((await cached.get('a'))?.node).toBe('a');
    expect((await cached.get('b'))?.node).toBe('b');
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('servesOneJob', () => {
  it('looks up its own job and answers not found for any other, without a lookup', async () => {
    const job = { project: 'owner', timeout: 60, node: 'node' };
    const get = vi.fn(async () => job);
    const one = servesOneJob('mine', { get });

    expect(await one.get('mine')).toBe(job);
    expect(await one.get('other')).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('mine');
  });
});
