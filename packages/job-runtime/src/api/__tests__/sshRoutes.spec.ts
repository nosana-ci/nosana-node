import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JOB_RUNTIME_PATHS } from '../paths.js';
import type { JobRuntimeDeps } from '../types.js';
import { serveJobRuntime } from './harness.js';

const JOB = 'JobAddr1111111111111111111111111111111111111';
const PROJECT = '11111111111111111111111111111111';
const GOOD_AUTH = 'signed-by-owner';
const sshPublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';

describe('SSH key routes', () => {
  let served: Awaited<ReturnType<typeof serveJobRuntime>>;
  let base: string;
  let flow: { id: string; state: { status: string } } | undefined;
  let ssh: {
    authorize: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
  };
  let deps: JobRuntimeDeps;

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    flow = { id: JOB, state: { status: 'running' } };
    ssh = {
      authorize: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([{ sshPublicKey }]),
      revoke: vi.fn().mockResolvedValue(undefined),
    };
    // The job owner's signature is checked by the router's middleware before
    // these handlers run; the fake validator accepts only GOOD_AUTH.
    deps = {
      flows: { getFlow: (id: string) => (id === JOB ? flow : undefined) } as never,
      tasks: { get: () => undefined },
      chainJobs: {
        get: async () => ({ project: PROJECT, timeout: 3600, node: 'node' }),
      },
      auth: {
        validate: (header: string) => header === GOOD_AUTH,
        validateHeaders: (headers) => headers.authorization === GOOD_AUTH,
      },
      events: new EventEmitter(),
      ssh,
    };
    served = await serveJobRuntime(deps);
    base = `${served.origin}/job/${JOB}`;
  });

  afterEach(async () => {
    await served.close();
  });

  it('requires the job owner signature', async () => {
    const response = await fetch(`${base}${JOB_RUNTIME_PATHS.sshKeys}`);
    expect(response.status).toBe(401);
    expect(ssh.list).not.toHaveBeenCalled();
  });

  it('accepts a permanent key without expiry', async () => {
    const response = await send('POST', JOB_RUNTIME_PATHS.sshAuthorize, {
      sshPublicKey,
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      authorized: true,
      job: JOB,
      sshUser: 'nosana',
    });
    expect(ssh.authorize).toHaveBeenCalledWith(JOB, sshPublicKey, undefined);
  });

  it('accepts an explicit expiry beyond five minutes', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const response = await send('POST', JOB_RUNTIME_PATHS.sshAuthorize, {
      sshPublicKey,
      expiresAt,
    });
    expect(response.status).toBe(201);
    expect((await response.json()).expiresAt).toBe(expiresAt);
    expect(ssh.authorize).toHaveBeenCalledWith(JOB, sshPublicKey, expiresAt);
  });

  it.each([
    null,
    '',
    'invalid',
    123,
    new Date(0).toISOString(),
    '2030-02-30T00:00:00Z',
  ])('rejects invalid expiry %s', async (expiresAt) => {
    const response = await send('POST', JOB_RUNTIME_PATHS.sshAuthorize, {
      sshPublicKey,
      expiresAt,
    });
    expect(response.status).toBe(400);
    expect(ssh.authorize).not.toHaveBeenCalled();
  });

  it('rejects an invalid key', async () => {
    const response = await send('POST', JOB_RUNTIME_PATHS.sshAuthorize, {
      sshPublicKey: 'not a key',
    });
    expect(response.status).toBe(400);
    expect(ssh.authorize).not.toHaveBeenCalled();
  });

  it.each([undefined, { id: JOB, state: { status: 'success' } }])(
    'rejects a missing or ended job',
    async (current) => {
      flow = current;
      const response = await send('POST', JOB_RUNTIME_PATHS.sshAuthorize, {
        sshPublicKey,
      });
      expect(response.status).toBe(404);
      expect(ssh.authorize).not.toHaveBeenCalled();
    },
  );

  it('answers 503 on every key route when the host has no SSH port', async () => {
    delete deps.ssh;
    for (const [method, path] of [
      ['POST', JOB_RUNTIME_PATHS.sshAuthorize],
      ['GET', JOB_RUNTIME_PATHS.sshKeys],
      ['DELETE', JOB_RUNTIME_PATHS.sshKeys],
    ]) {
      const response = await send(
        method,
        path,
        method === 'GET' ? undefined : { sshPublicKey },
      );
      expect(response.status).toBe(503);
    }
  });

  it('lists and revokes through the port', async () => {
    const listed = await send('GET', JOB_RUNTIME_PATHS.sshKeys);
    expect(await listed.json()).toEqual({
      job: JOB,
      sshUser: 'nosana',
      keys: [{ sshPublicKey }],
    });
    const revoked = await send('DELETE', JOB_RUNTIME_PATHS.sshKeys, {
      sshPublicKey,
    });
    expect(await revoked.json()).toEqual({
      job: JOB,
      sshUser: 'nosana',
      revoked: true,
    });
    expect(ssh.revoke).toHaveBeenCalledWith(JOB, sshPublicKey);
  });

  it("answers a port error's own status and message", async () => {
    ssh.list.mockRejectedValue(
      Object.assign(new Error('SSH access is not enabled on this node'), {
        status: 503,
      }),
    );
    const response = await send('GET', JOB_RUNTIME_PATHS.sshKeys);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'SSH access is not enabled on this node',
    });
  });

  it('never reports success when the sidecar write fails', async () => {
    ssh.authorize.mockRejectedValue(new Error('internal detail'));
    const response = await send('POST', JOB_RUNTIME_PATHS.sshAuthorize, {
      sshPublicKey,
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'Could not apply SSH access on the node',
    });
  });
});
