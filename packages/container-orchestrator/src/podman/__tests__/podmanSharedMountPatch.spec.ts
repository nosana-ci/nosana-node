import { describe, expect, it, vi } from 'vitest';
import type { RequestInit, Response } from 'undici';

import {
  ensurePodmanSharedMount,
  PODMAN_RSHARED_PATCH_SCRIPT,
  type LibPodPatchClient,
} from '../podmanSharedMountPatch.js';

function fakeResponse(status: number, body: string | Buffer): Response {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return {
    status,
    text: async () => buf.toString('utf8'),
    json: async () => JSON.parse(buf.toString('utf8')),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  } as unknown as Response;
}

function createMockPodman(options: {
  exitCode?: number;
  logs?: string;
  createStatus?: number;
  startStatus?: number;
} = {}) {
  const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
  const libPodAPICall = vi.fn(async (reqPath: string, init: RequestInit) => {
    const parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ path: reqPath, method: init.method, body: parsedBody });

    if (reqPath === '/containers/create') {
      const status = options.createStatus ?? 201;
      return fakeResponse(
        status,
        status === 201 ? JSON.stringify({ Id: 'patch-123' }) : 'create error',
      );
    }
    if (reqPath === '/containers/patch-123/start') {
      const status = options.startStatus ?? 204;
      return fakeResponse(status, status === 204 ? '' : 'start error');
    }
    if (reqPath === '/containers/patch-123/wait') {
      return fakeResponse(200, String(options.exitCode ?? 0));
    }
    if (reqPath.startsWith('/containers/patch-123/logs')) {
      return fakeResponse(200, options.logs ?? 'PATCHED\n');
    }
    return fakeResponse(204, '');
  });

  const client: LibPodPatchClient = {
    pullImage: vi.fn(async () => undefined),
    libPodAPICall,
  };

  return { client, calls, libPodAPICall };
}

describe('ensurePodmanSharedMount', () => {
  it('patches /root/.nosana via libpod with minimal caps and cleans up the helper container', async () => {
    const { client, calls } = createMockPodman({ logs: 'PATCHED\n' });
    const logger = { log: vi.fn(), warn: vi.fn() };

    const result = await ensurePodmanSharedMount(client, {
      image: 'rclone/rclone:1.68.2',
      logger,
    });

    expect(result).toEqual({ status: 'patched' });
    expect(client.pullImage).toHaveBeenCalledWith('rclone/rclone:1.68.2');

    const createCall = calls.find((c) => c.path === '/containers/create');
    expect(createCall?.body).toMatchObject({
      image: 'rclone/rclone:1.68.2',
      entrypoint: ['sh', '-c'],
      command: [PODMAN_RSHARED_PATCH_SCRIPT],
      pidns: { nsmode: 'host' },
      cgroups_mode: 'enabled',
      cap_drop: ['ALL'],
      cap_add: ['SYS_ADMIN', 'SYS_PTRACE', 'SYS_CHROOT'],
      selinux_opts: ['disable'],
      apparmor_profile: 'unconfined',
      seccomp_profile_path: 'unconfined',
      netns: { nsmode: 'none' },
      read_only_filesystem: true,
    });
    expect(
      calls.some((c) => c.method === 'DELETE' && c.path === '/containers/patch-123?force=true'),
    ).toBe(true);
    expect(logger.log).toHaveBeenCalled();
  });

  it('returns already_shared and skipped for non-containerized hosts cleanly', async () => {
    const shared = createMockPodman({ logs: 'ALREADY_SHARED\n' });
    const native = createMockPodman({ logs: 'SKIP_NOT_CONTAINERIZED\n' });
    const logger = { log: vi.fn(), warn: vi.fn() };

    expect(
      await ensurePodmanSharedMount(shared.client, { image: 'rclone/rclone:1.68.2', logger }),
    ).toEqual({ status: 'already_shared' });

    expect(
      await ensurePodmanSharedMount(native.client, { image: 'rclone/rclone:1.68.2', logger }),
    ).toEqual({ status: 'skipped', reason: 'not-containerized' });
  });

  it('catches errors without throwing and still removes the helper container on non-zero exit', async () => {
    const { client, calls } = createMockPodman({
      exitCode: 1,
      logs: 'nsenter: Operation not permitted',
    });
    const logger = { log: vi.fn(), warn: vi.fn() };

    const result = await ensurePodmanSharedMount(client, {
      image: 'rclone/rclone:1.68.2',
      logger,
    });

    expect(result.status).toBe('failed');
    expect(logger.warn).toHaveBeenCalled();
    expect(
      calls.some((c) => c.method === 'DELETE' && c.path === '/containers/patch-123?force=true'),
    ).toBe(true);
  });
});
