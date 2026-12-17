import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JOB_RUNTIME_PATHS } from '../paths.js';
import type { JobRuntimeDeps, JobVolumesPort } from '../types.js';
import { serveJobRuntime } from './harness.js';

const JOB = 'JobAddr1111111111111111111111111111111111111';
const PROJECT = '11111111111111111111111111111111';
const GOOD_AUTH = 'signed-by-owner';
const VOLUMES_ROOT = '/mnt/nosana/volumes';

const MOUNT_BODY = {
  name: 'datasets',
  type: 's3',
  bucket: 'my-bucket/datasets',
  url: 'https://r2.example.com',
  IAM: {
    REGION: 'auto',
    ACCESS_KEY_ID: 'key-id',
    SECRET_ACCESS_KEY: 'secret-key',
  },
};

describe('Volume routes', () => {
  let served: Awaited<ReturnType<typeof serveJobRuntime>>;
  let base: string;
  let flow: { id: string; state: { status: string } } | undefined;
  let volumes: {
    volumesRoot: string;
    mount: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    unmount: ReturnType<typeof vi.fn>;
  };
  let deps: JobRuntimeDeps;

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: GOOD_AUTH,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  beforeEach(async () => {
    flow = { id: JOB, state: { status: 'running' } };
    volumes = {
      volumesRoot: VOLUMES_ROOT,
      mount: vi.fn().mockResolvedValue({
        alreadyMounted: false,
        volume: {
          name: 'datasets',
          type: 's3',
          path: `${VOLUMES_ROOT}/datasets`,
          readonly: false,
          source: 'api',
        },
      }),
      list: vi.fn().mockResolvedValue([
        {
          name: 'workspace',
          type: 's3',
          path: `${VOLUMES_ROOT}/workspace`,
          readonly: false,
          source: 'job-definition',
        },
      ]),
      unmount: vi.fn().mockResolvedValue({ name: 'datasets', flushed: true }),
    };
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
      volumes: volumes as unknown as JobVolumesPort,
    };
    served = await serveJobRuntime(deps);
    base = `${served.origin}/job/${JOB}`;
  });

  afterEach(async () => {
    await served.close();
  });

  it('requires the job owner signature on volume routes', async () => {
    const response = await fetch(`${base}${JOB_RUNTIME_PATHS.volumes}`);
    expect(response.status).toBe(401);
    expect(volumes.list).not.toHaveBeenCalled();
  });

  it('mounts a volume (201 new, 200 idempotent), lists active volumes, and unmounts by name', async () => {
    const created = await send('POST', JOB_RUNTIME_PATHS.volumes, MOUNT_BODY);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({
      job: JOB,
      volumesRoot: VOLUMES_ROOT,
      volume: {
        name: 'datasets',
        type: 's3',
        path: `${VOLUMES_ROOT}/datasets`,
        readonly: false,
        source: 'api',
      },
    });
    expect(volumes.mount).toHaveBeenCalledWith(MOUNT_BODY);

    volumes.mount.mockResolvedValueOnce({
      alreadyMounted: true,
      volume: {
        name: 'datasets',
        type: 's3',
        path: `${VOLUMES_ROOT}/datasets`,
        readonly: false,
        source: 'api',
      },
    });
    const idempotent = await send('POST', JOB_RUNTIME_PATHS.volumes, MOUNT_BODY);
    expect(idempotent.status).toBe(200);

    const listed = await send('GET', JOB_RUNTIME_PATHS.volumes);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      job: JOB,
      volumesRoot: VOLUMES_ROOT,
      volumes: [
        {
          name: 'workspace',
          type: 's3',
          path: `${VOLUMES_ROOT}/workspace`,
          readonly: false,
          source: 'job-definition',
        },
      ],
    });

    const deleted = await send('DELETE', '/volumes/datasets');
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({
      job: JOB,
      volumesRoot: VOLUMES_ROOT,
      unmounted: true,
      name: 'datasets',
      flushed: true,
    });
    expect(volumes.unmount).toHaveBeenCalledWith('datasets', { force: false });

    const forceDeleted = await send('DELETE', '/volumes/datasets?force=true');
    expect(forceDeleted.status).toBe(200);
    expect(volumes.unmount).toHaveBeenLastCalledWith('datasets', { force: true });
  });

  it('surfaces flushError when unmount finishes with a flush failure', async () => {
    volumes.unmount.mockResolvedValueOnce({
      name: 'datasets',
      flushed: false,
      flushError: 'Cloud volume "datasets" failed to finish uploading.',
    });

    const response = await send('DELETE', '/volumes/datasets');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      unmounted: true,
      name: 'datasets',
      flushed: false,
      flushError: 'Cloud volume "datasets" failed to finish uploading.',
    });
  });

  it.each([undefined, { id: JOB, state: { status: 'success' } }])(
    'rejects a missing or ended job with 404',
    async (current) => {
      flow = current;
      const response = await send('POST', JOB_RUNTIME_PATHS.volumes, MOUNT_BODY);
      expect(response.status).toBe(404);
      expect(volumes.mount).not.toHaveBeenCalled();
    },
  );

  it('answers 503 on every volume route when no volume provider is wired', async () => {
    delete deps.volumes;
    for (const [method, path] of [
      ['GET', JOB_RUNTIME_PATHS.volumes],
      ['POST', JOB_RUNTIME_PATHS.volumes],
      ['DELETE', '/volumes/datasets'],
    ]) {
      const response = await send(method, path, method === 'POST' ? MOUNT_BODY : undefined);
      expect(response.status).toBe(503);
    }
  });

  it('propagates HTTP status errors from the port and maps unknown errors to 502', async () => {
    volumes.mount.mockRejectedValueOnce(Object.assign(new Error('already mounted'), { status: 409 }));
    const conflict = await send('POST', JOB_RUNTIME_PATHS.volumes, MOUNT_BODY);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'already mounted' });

    volumes.unmount.mockRejectedValueOnce(new Error('unexpected daemon failure'));
    const badGateway = await send('DELETE', '/volumes/datasets');
    expect(badGateway.status).toBe(502);
    expect(await badGateway.json()).toEqual({
      error: 'Could not apply volume change on the node',
    });
  });
});
