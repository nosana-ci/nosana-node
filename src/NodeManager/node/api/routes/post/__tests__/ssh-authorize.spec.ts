import { describe, expect, it, vi } from 'vitest';
import {
  postSshAuthorizeRoute,
  getSshKeysRoute,
  putSshKeysRoute,
  deleteSshKeyRoute,
} from '../ssh-authorize.js';

const sshPublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';

// The job owner's signature is checked by the shared middleware before these
// handlers run, so the fixture carries no header.
function fixture(body: unknown) {
  const req: any = {
    params: { jobId: 'job-123' },
    body,
    repository: {
      getFlow: vi.fn(() => ({ project: 'owner', state: { status: 'running' } })),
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

describe('SSH key routes', () => {
  it('accepts a permanent key without expiry', async () => {
    const { req, res } = fixture({ sshPublicKey });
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
      sshUser: 'nosana',
    });
  });
  it('accepts an explicit expiry beyond five minutes', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { req, res } = fixture({ sshPublicKey, expiresAt });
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
    const { req, res } = fixture({ sshPublicKey, expiresAt });
    await postSshAuthorizeRoute(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(req.provider.authorizeSshKeyForJob).not.toHaveBeenCalled();
  });
  it.each([undefined, { project: 'owner', state: { status: 'success' } }])(
    'rejects a missing or ended job',
    async (flow) => {
      const { req, res } = fixture({ sshPublicKey });
      req.repository.getFlow.mockReturnValue(flow);
      await postSshAuthorizeRoute(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(req.provider.authorizeSshKeyForJob).not.toHaveBeenCalled();
    },
  );
  it('answers 503 on every key route when the provider is unavailable', async () => {
    for (const route of [
      postSshAuthorizeRoute,
      getSshKeysRoute,
      putSshKeysRoute,
      deleteSshKeyRoute,
    ]) {
      const { req, res } = fixture({ sshPublicKey, publicKeys: [] });
      req.provider = undefined;
      await route(req, res);
      expect(res.status).toHaveBeenCalledWith(503);
    }
  });
  it('lists, replaces, and revokes through the provider', async () => {
    const { req, res } = fixture({ sshPublicKey, publicKeys: [] });
    await getSshKeysRoute(req, res);
    expect(res.json).toHaveBeenCalledWith({
      job: 'job-123',
      sshUser: 'nosana',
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
  it('never reports success when the sidecar write fails', async () => {
    const { req, res } = fixture({ sshPublicKey });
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
