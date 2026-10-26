import nacl from 'tweetnacl';
import {
  createNosanaAuthorization,
  createWalletFromBytes,
  generateWallet,
  validate,
  validateHeaders,
  walletToAuthorizationSigner,
  type Wallet,
} from '@nosana/kit';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createVerifyJobOwnerSignatureMiddleware } from '../middlewares/verifyJobOwnerSignature.js';
import { verifyWSJobOwnerSignature } from '../middlewares/verifyWSSignatures.js';
import type { JobRuntimeDeps } from '../types.js';

let owner: Wallet;
const chain = { job: undefined as any };

// The kit's validation, as the sidecar's chain wires it.
const deps = {
  chainJobs: { get: async () => chain.job },
  auth: { validate, validateHeaders },
} as unknown as JobRuntimeDeps;

beforeAll(async () => {
  owner = await generateWallet();
});

/** A header as a poster on the kit signs it. */
async function sign(signer: Wallet, message = 'job-123') {
  return (
    await createNosanaAuthorization(
      walletToAuthorizationSigner(signer),
    ).generateHeaders(message, { includeTime: true })
  ).get('authorization');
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

/** A header with its timestamp moved `ageMs` into the past. */
const aged = (header: string, ageMs: number) =>
  header.replace(/:\d+$/, `:${Date.now() - ageMs}`);

describe('verifyJobOwnerSignature', () => {
  it('lets the job poster through', async () => {
    chain.job = { project: owner.address, timeout: 3600 };
    const { res, next } = await call(await sign(owner));
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects another wallet, another job and malformed or missing headers', async () => {
    chain.job = { project: owner.address, timeout: 3600 };
    const headers = [
      await sign(await generateWallet()),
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

  it('answers a forged signature as unauthorized, and a refused one with the reason', async () => {
    chain.job = { project: owner.address, timeout: 3600 };

    const forged = await call(await sign(await generateWallet()));
    expect(forged.res.send).toHaveBeenCalledWith('Unauthorized Request');

    const otherJob = await call(await sign(owner, 'job-456'));
    expect(otherJob.res.send).toHaveBeenCalledWith(
      'Unauthorized Request: Failed to authenticate message.',
    );
  });

  it('takes the job timeout as the header expiry, in seconds', async () => {
    chain.job = { project: owner.address, timeout: 3600 };
    const header = (await sign(owner))!;

    const fresh = await call(aged(header, 3_599_000));
    expect(fresh.next).toHaveBeenCalledOnce();

    const expired = await call(aged(header, 3_601_000));
    expect(expired.next).not.toHaveBeenCalled();
    expect(expired.res.status).toHaveBeenCalledWith(401);
    expect(expired.res.send).toHaveBeenCalledWith(
      'Unauthorized Request: Authorization has expired.',
    );
  });

  it('rejects a job the chain does not know', async () => {
    chain.job = undefined;
    const { res, next } = await call(await sign(owner));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

/**
 * Posters sign with either SDK: the wire format (`message:base58sig:ms`) is
 * the same, so a header from each validates against the same owner.
 */
describe('job owner headers from either SDK', () => {
  // A fixed key, so the old SDK's header for it is a fixed string.
  const keys = nacl.sign.keyPair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  /**
   * What @nosana/sdk 0.4.87's AuthorizationManager signed for 'job-123' with
   * this key, captured before the SDK was removed. It signs the message alone
   * and appends the time unsigned, so any current time makes it a fresh header.
   */
  const OLD_SDK_SIGNATURE =
    '3RRHq38ewnhSsHAgMHTHDeP34pkHisRr8d21CYkiPFFcBdhnbMpe5oaj6uA3b5hTFoKT8XmgLjyrGQmRh9UnaEFw';
  let poster: Wallet;

  beforeAll(async () => {
    poster = await createWalletFromBytes(keys.secretKey);
  });

  it('accepts a header from the kit', async () => {
    chain.job = { project: poster.address, timeout: 3600 };
    const header = (
      await createNosanaAuthorization(
        walletToAuthorizationSigner(poster),
      ).generateHeaders('job-123', { includeTime: true })
    ).get('authorization');

    const { next } = await call(header);
    expect(next).toHaveBeenCalledOnce();
  });

  it('accepts a header from the old SDK', async () => {
    chain.job = { project: poster.address, timeout: 3600 };

    const { next } = await call(`job-123:${OLD_SDK_SIGNATURE}:${Date.now()}`);
    expect(next).toHaveBeenCalledOnce();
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
    chain.job = { project: owner.address, timeout: 3600 };
    const { next } = await subscribe((await sign(owner))!);
    expect(next).toHaveBeenCalledOnce();
  });

  it('refuses another wallet and a header signed for another job', async () => {
    chain.job = { project: owner.address, timeout: 3600 };

    const forged = await subscribe((await sign(await generateWallet()))!);
    expect(forged.next).not.toHaveBeenCalled();

    const otherJob = await subscribe((await sign(owner, 'job-456'))!);
    expect(otherJob.next).not.toHaveBeenCalled();
    expect(otherJob.ws.close).toHaveBeenCalledWith(4001, 'Unauthorized Request');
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
