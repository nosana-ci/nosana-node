import { describe, expect, it, vi } from 'vitest';

const validate = vi.fn(() => true);
const validateHeaders = vi.fn(() => true);
const jobs = { get: vi.fn() };
const createNosanaClient = vi.fn(() => ({ jobs }));

vi.mock('@nosana/kit', async (original) => ({
  ...(await original<object>()),
  createNosanaClient,
  validate,
  validateHeaders,
}));

const { cacheJobLookups, createJobRuntimeChain, servesOneJob } = await import(
  '../chain.js'
);

const JOB = 'So11111111111111111111111111111111111111112';
const OWNER = '11111111111111111111111111111111';

describe('createJobRuntimeChain', () => {
  it('builds a kit client without a wallet on the given RPC', async () => {
    process.env.SOLANA_WALLET = 'the-node-wallet';
    const { chainJobs, auth, getJob } = createJobRuntimeChain(
      'devnet',
      'https://rpc.example',
    );

    // No wallet: never the environment's.
    expect(createNosanaClient).toHaveBeenCalledWith('devnet', {
      logLevel: 'error',
      solana: { rpcEndpoint: 'https://rpc.example' },
    });
    delete process.env.SOLANA_WALLET;

    // The auth view of the job, its timeout a number whatever its type says.
    const onchain = {
      address: JOB,
      project: OWNER,
      node: 'node',
      timeout: 3600n,
      ipfsJob: 'QmDefinition',
    };
    jobs.get.mockResolvedValue(onchain);
    await expect(chainJobs.get(JOB)).resolves.toStrictEqual({
      project: OWNER,
      timeout: 3600,
      node: 'node',
    });
    expect(jobs.get).toHaveBeenCalledWith(JOB);
    await expect(getJob(JOB)).resolves.toBe(onchain);

    // A string that is no address is not looked up.
    jobs.get.mockClear();
    await expect(getJob('not an address')).rejects.toThrow();
    await expect(chainJobs.get('not an address')).rejects.toThrow();
    expect(jobs.get).not.toHaveBeenCalled();

    // Validation is the kit's, reachable without a wallet.
    const headers = { authorization: 'signed' };
    const key = new Uint8Array(32);
    expect(auth.validateHeaders(headers, key, { key: 'authorization', expiry: 60 })).toBe(true);
    expect(validateHeaders).toHaveBeenCalledWith(headers, key, { key: 'authorization', expiry: 60 });
    expect(auth.validate('signed', key)).toBe(true);
    expect(validate).toHaveBeenCalledWith('signed', key);
  });

  it('keeps the network default RPC when none is given', () => {
    createJobRuntimeChain('mainnet');

    // Only the kit's errors are logged, on the network's own RPC.
    expect(createNosanaClient).toHaveBeenLastCalledWith('mainnet', { logLevel: 'error' });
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
