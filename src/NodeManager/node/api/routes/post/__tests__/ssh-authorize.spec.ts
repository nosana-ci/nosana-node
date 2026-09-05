import { Keypair } from '@solana/web3.js';
import { AuthorizationManager } from '@nosana/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  postSshAuthorizeRoute,
  getSshKeysRoute,
  putSshKeysRoute,
  deleteSshKeyRoute,
} from '../ssh-authorize.js';

vi.mock('../../../../../sdk/index.js', async () => {
  const { AuthorizationManager } = await import('@nosana/sdk');
  const { Keypair } = await import('@solana/web3.js');
  return {
    getSDK: () => ({
      authorization: new AuthorizationManager(Keypair.generate()),
    }),
  };
});

const sshPublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';
const owner = Keypair.generate();
async function fixture(body: unknown, signer = owner) {
  const headers = await new AuthorizationManager(signer).generateHeader(
    'job-123',
  );
  const req: any = {
    params: { jobId: 'job-123' },
    headers: { authorization: headers.get('authorization') },
    body,
    repository: {
      getFlow: vi.fn(() => ({
        project: owner.publicKey.toString(),
        state: { status: 'running' },
      })),
    },
    provider: {
      authorizeSshKeyForJob: vi.fn().mockResolvedValue(undefined),
      listSshKeysForJob: vi.fn().mockResolvedValue([{ sshPublicKey }]),
      replaceSshKeysForJob: vi.fn().mockResolvedValue([]),
      revokeSshKeyForJob: vi.fn().mockResolvedValue(undefined),
    },
  };
  const res: any = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return { req, res };
}

describe('SSH header authorization routes', () => {
  it('accepts the standard Kit header and a permanent key without expiry', async () => {
    const { req, res } = await fixture({ sshPublicKey });
    await postSshAuthorizeRoute(req, res);
    expect(req.provider.authorizeSshKeyForJob).toHaveBeenCalledWith(
      'job-123',
      sshPublicKey,
      undefined,
    );
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({
      authorized: true,
      job: 'job-123',
      sshUser: 'nosana-job-123',
    });
  });
  it('accepts an explicit expiry beyond five minutes', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { req, res } = await fixture({ sshPublicKey, expiresAt });
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].expiresAt).toBe(expiresAt);
  });
  it.each([
    null,
    '',
    'invalid',
    123,
    new Date(0).toISOString(),
    '2030-02-30T00:00:00Z',
  ])('rejects invalid expiry %s', async (expiresAt) => {
    const { req, res } = await fixture({ sshPublicKey, expiresAt });
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(req.provider.authorizeSshKeyForJob).not.toHaveBeenCalled();
  });
  it.each([undefined, 'bad', ['bad'], 'job-123:not-base58'])(
    'rejects malformed auth %s',
    async (header) => {
      const { req, res } = await fixture({ sshPublicKey });
      req.headers.authorization = header;
      await postSshAuthorizeRoute(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(req.provider.authorizeSshKeyForJob).not.toHaveBeenCalled();
    },
  );
  it('rejects a valid signature from another wallet', async () => {
    const { req, res } = await fixture({ sshPublicKey }, Keypair.generate());
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(401);
  });
  it('rejects the old signed body when no header is supplied', async () => {
    const { req, res } = await fixture({ message: 'old', signature: 'old' });
    req.headers = {};
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(401);
  });
  it.each([
    undefined,
    {
      project: owner.publicKey.toString(),
      state: { endTime: 1, status: 'success' },
    },
  ])('rejects a missing or ended job', async (flow) => {
    const { req, res } = await fixture({ sshPublicKey });
    req.repository.getFlow.mockReturnValue(flow);
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
  it.each([getSshKeysRoute, putSshKeysRoute, deleteSshKeyRoute])(
    'protects every key-management route',
    async (route) => {
      const { req, res } = await fixture(
        { sshPublicKey, publicKeys: [] },
        Keypair.generate(),
      );
      await route(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      for (const method of Object.values(req.provider))
        expect(method).not.toHaveBeenCalled();
    },
  );
  it('lists, replaces, and revokes through authenticated provider operations', async () => {
    const { req, res } = await fixture({ sshPublicKey, publicKeys: [] });
    await getSshKeysRoute(req, res);
    expect(res.json).toHaveBeenCalledWith({
      job: 'job-123',
      sshUser: 'nosana-job-123',
      keys: [{ sshPublicKey }],
    });
    await putSshKeysRoute(req, res);
    expect(req.provider.replaceSshKeysForJob).toHaveBeenCalledWith(
      'job-123',
      [],
    );
    await deleteSshKeyRoute(req, res);
    expect(req.provider.revokeSshKeyForJob).toHaveBeenCalledWith(
      'job-123',
      sshPublicKey,
    );
  });
  it('never reports success when the gateway write fails', async () => {
    const { req, res } = await fixture({ sshPublicKey });
    req.provider.authorizeSshKeyForJob.mockRejectedValue(
      new Error('internal detail'),
    );
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain(
      'internal detail',
    );
  });
});
