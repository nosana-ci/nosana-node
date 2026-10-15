import { Keypair } from '@solana/web3.js';
import { AuthorizationManager } from '@nosana/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createVerifyJobOwnerSignatureMiddleware } from '../middlewares/verifyJobOwnerSignature.js';
import { verifyWSJobOwnerSignature } from '../middlewares/verifyWSSignatures.js';
import type { JobRuntimeDeps } from '../types.js';

const owner = Keypair.generate();
const chain = { job: undefined as any };

const deps = {
  chainJobs: { get: async () => chain.job },
  auth: new AuthorizationManager(Keypair.generate()),
} as unknown as JobRuntimeDeps;

async function sign(signer: Keypair, message = 'job-123') {
  return (await new AuthorizationManager(signer).generateHeader(message)).get(
    'authorization',
  );
}

async function call(authorization: unknown) {
  const req: any = {
    jobRuntime: { jobId: 'job-123', deps },
    headers: { authorization },
  };
  const res: any = {
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  const next = vi.fn();
  await createVerifyJobOwnerSignatureMiddleware(deps)(req, res, next);
  return { res, next };
}

describe('verifyJobOwnerSignature', () => {
  it('lets the job poster through', async () => {
    chain.job = { project: owner.publicKey, timeout: 3600 };
    const { res, next } = await call(await sign(owner));
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects another wallet, another job and malformed or missing headers', async () => {
    chain.job = { project: owner.publicKey, timeout: 3600 };
    const headers = [
      await sign(Keypair.generate()),
      await sign(owner, 'job-456'),
      undefined,
      'bad',
      ['bad'],
      'job-123:not-base58',
    ];
    for (const header of headers) {
      const { res, next } = await call(header);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    }
  });

  it('rejects a job the chain does not know', async () => {
    chain.job = undefined;
    const { res, next } = await call(await sign(owner));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('verifyWSJobOwnerSignature', () => {
  async function subscribe(header: string) {
    const ws: any = { close: vi.fn() };
    const next = vi.fn();
    await verifyWSJobOwnerSignature(
      deps,
      ws,
      header,
      { jobAddress: 'job-123' },
      next,
    );
    return { ws, next };
  }

  it('lets the job poster subscribe', async () => {
    chain.job = { project: owner.publicKey, timeout: 3600 };
    const { next } = await subscribe(await sign(owner));
    expect(next).toHaveBeenCalledOnce();
  });

  it('refuses another wallet and a header signed for another job', async () => {
    chain.job = { project: owner.publicKey, timeout: 3600 };
    for (const header of [
      await sign(Keypair.generate()),
      await sign(owner, 'job-456'),
    ]) {
      const { next } = await subscribe(header);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('caps a long close reason at 123 bytes', async () => {
    chain.job = undefined;
    const ws: any = { close: vi.fn() };
    await verifyWSJobOwnerSignature(
      deps,
      ws,
      '',
      { jobAddress: 'x'.repeat(200) },
      vi.fn(),
    );
    const [code, reason] = ws.close.mock.calls[0];
    expect(code).toBe(1008);
    expect(Buffer.byteLength(reason, 'utf8')).toBe(123);
  });
});
