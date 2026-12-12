import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { RcloneMountManager } from '../RcloneMountManager.js';
import type { S3RcloneSpec } from '../rcloneVolumeSpec.js';

const SPEC: S3RcloneSpec = {
  remotePath: 'testbucket/data',
  region: 'us-east-1',
  accessKeyId: 'testkey',
  secretAccessKey: 'testsecret',
  endpoint: 'http://s3:9000',
  forcePathStyle: true,
  shared: false,
};

describe('RcloneMountManager', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      if (cleanup) await cleanup();
    }
  });

  async function createHarness(
    options: {
      sidecarExits?: boolean;
      outOfSpace?: () => boolean;
      bytesUsed?: () => number;
      outOfSpacePollIntervalMs?: number;
    } = {},
  ) {
    const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-rclone-mgr-'));
    const servers: http.Server[] = [];

    cleanups.push(async () => {
      for (const s of servers) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
      await fs.rm(hostDir, { recursive: true, force: true });
    });

    type RunContainerOpts = { HostConfig: { Mounts: Array<{ Source: string; Target: string }> } };
    const runContainer = vi.fn(async (createOpts: RunContainerOpts) => {
      if (!options.sidecarExits) {
        const rcMount = createOpts.HostConfig.Mounts.find((m) => m.Target === '/rc');
        if (!rcMount) throw new Error('missing /rc mount');
        const sockPath = path.join(rcMount.Source, 'rclone.sock');
        const server = http.createServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              diskCache: {
                uploadsInProgress: 0,
                uploadsQueued: 0,
                bytesUsed: options.bytesUsed?.() ?? 0,
                outOfSpace: options.outOfSpace?.() ?? false,
              },
            }),
          );
        });
        await new Promise<void>((resolve) => server.listen(sockPath, resolve));
        servers.push(server);
      }
      return { id: 'sidecar-1' };
    });

    const orchestration = {
      createNetwork: vi.fn(async () => undefined),
      doesContainerExist: vi.fn(async () => false),
      stopAndDeleteContainer: vi.fn(async () => undefined),
      hasVolume: vi.fn(async () => false),
      createVolume: vi.fn(async (Name?: string) => ({ Name: Name ?? 'vol' })),
      deleteVolume: vi.fn(async () => undefined),
      resolveHostPath: vi.fn(async (p: string) => p),
      runContainer,
      isContainerExited: vi.fn(async () => options.sidecarExits ?? false),
      getContainer: vi.fn(() => ({
        logs: vi.fn(async () => Buffer.from('bad credentials')),
      })),
      getContainersByLabels: vi.fn(async () => []),
    } as unknown as ContainerOrchestrationInterface;

    const pullImage = vi.fn(async () => undefined);
    const reclaimSpace = vi.fn(async () => ({ ok: true }));
    const manager = new RcloneMountManager(orchestration, pullImage, {
      jobId: 'job-123',
      hostDir,
      config: {
        image: 'rclone/rclone:1.68.2',
        cacheMaxSize: '1G',
        minFreeSpace: '5G',
      },
      reclaimSpace,
      outOfSpacePollIntervalMs: options.outOfSpacePollIntervalMs ?? 60_000,
    });

    return { hostDir, manager, orchestration, pullImage, runContainer, reclaimSpace };
  }

  it('reclaims proactively on mount, deduplicates concurrent calls, and cleans up on unmount', async () => {
    const { manager, runContainer, orchestration, reclaimSpace } = await createHarness();

    const [path1, path2] = await Promise.all([
      manager.ensureMount(SPEC),
      manager.ensureMount(SPEC),
    ]);

    expect(reclaimSpace).toHaveBeenCalledTimes(1);
    expect(reclaimSpace).toHaveBeenCalledWith({ neededBytes: 1024 ** 3 });
    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(path1).toBe(path2);
    expect(path1).toMatch(/\/mnt\/data$/);
    expect(runContainer.mock.calls[0]).toHaveLength(1);

    await manager.unmountAll();
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
  });

  it('triggers reactive disk reclamation when VFS reports outOfSpace mid-job', async () => {
    let outOfSpace = false;
    const { manager, reclaimSpace } = await createHarness({
      outOfSpace: () => outOfSpace,
      outOfSpacePollIntervalMs: 25,
    });

    await manager.ensureMount(SPEC);
    expect(reclaimSpace).toHaveBeenCalledTimes(1);

    outOfSpace = true;
    await vi.waitFor(() => {
      expect(reclaimSpace).toHaveBeenCalledWith({ forceEvictOne: true });
    });

    await manager.unmountAll();
  });

  it('triggers threshold reclamation while VFS cache holds data mid-job', async () => {
    let bytesUsed = 0;
    const { manager, reclaimSpace } = await createHarness({
      bytesUsed: () => bytesUsed,
      outOfSpacePollIntervalMs: 25,
    });

    await manager.ensureMount(SPEC);
    expect(reclaimSpace).toHaveBeenCalledTimes(1);

    bytesUsed = 64 * 1024 * 1024;
    await vi.waitFor(() => {
      expect(reclaimSpace).toHaveBeenCalledWith({});
    });

    await manager.unmountAll();
  });

  it('fails fast with container logs and cleans up when sidecar exits early', async () => {
    const { manager, orchestration } = await createHarness({ sidecarExits: true });

    await expect(manager.ensureMount(SPEC)).rejects.toThrow(/bad credentials/);

    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
  });
});
