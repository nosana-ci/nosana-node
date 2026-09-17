import { Keypair } from '@solana/web3.js';
import { AuthorizationManager } from '@nosana/sdk';
import { describe, expect, it, vi } from 'vitest';
import { verifyJobOwnerSignatureMiddleware } from '../verifyJobOwnerSignatureMiddleware.js';

const chain = vi.hoisted(() => ({ job: undefined as any }));

vi.mock('../../../../../sdk/index.js', async () => {
  const { AuthorizationManager } = await import('@nosana/sdk');
  const { Keypair } = await import('@solana/web3.js');
  return {
    getSDK: () => ({
      authorization: new AuthorizationManager(Keypair.generate()),
      jobs: { get: async () => chain.job },
    }),
  };
});

const owner = Keypair.generate();

async function call(signer?: Keypair, rawHeader?: unknown) {
  const authorization = signer
    ? (await new AuthorizationManager(signer).generateHeader('job-123')).get(
        'authorization',
      )
    : rawHeader;
  const req: any = {
    params: { jobId: 'job-123' },
    headers: { authorization },
  };
  const res: any = {
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  const next = vi.fn();
  await verifyJobOwnerSignatureMiddleware(req, res, next);
  return { res, next };
}

describe('verifyJobOwnerSignatureMiddleware', () => {
  it('lets the job poster through', async () => {
    chain.job = { project: owner.publicKey, timeout: 3600 };
    const { res, next } = await call(owner);
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects another wallet and malformed or missing headers', async () => {
    chain.job = { project: owner.publicKey, timeout: 3600 };
    const attempts = [
      call(Keypair.generate()),
      call(undefined, undefined),
      call(undefined, 'bad'),
      call(undefined, ['bad']),
      call(undefined, 'job-123:not-base58'),
    ];
    for (const attempt of attempts) {
      const { res, next } = await attempt;
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    }
  });

  it('rejects a job the chain does not know', async () => {
    chain.job = undefined;
    const { res, next } = await call(owner);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
