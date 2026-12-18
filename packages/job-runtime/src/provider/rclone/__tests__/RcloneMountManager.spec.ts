import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperationError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { JobRuntimeErrorReport } from '../../../host/contract.js';
import type { VolumeAttachment } from '../../cloudVolumes/volumeAttachments.js';
import {
  RC_AUTH_FILE_NAME,
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNTED_AT_LABEL,
  RCLONE_VOLUME_NAME_LABEL,
  RclonePermanentMountError,
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
  type RcloneLogLevel,
} from '../rcloneConfig.js';
import { readLiveAttachments, recordLiveAttachments } from '../liveAttachmentsRecord.js';
import { RcloneMountManager } from '../RcloneMountManager.js';
import { volumeSidecarName } from '../rcloneSidecarLayout.js';
import { rcloneMountId, rcloneVolumeId, type S3RcloneSpec } from '../rcloneVolumeSpec.js';

const SPEC: S3RcloneSpec = {
  volumeName: 'workspace',
  remotePath: 'testbucket/data',
  region: 'us-east-1',
  accessKeyId: 'AKIA_TEST_KEY',
  secretAccessKey: 'super-secret-value-123',
  endpoint: 'https://r2.example.com',
  forcePathStyle: true,
};

const MOUNTED_AT = '2026-01-01T00:00:00.000Z';
const LIVE: VolumeAttachment = { opId: 'trainer', target: '/home/data', readonly: false, kind: 'live' };

/** The definition path: a sidecar for `spec`, its host directory for a container bind. */
async function ensureDefinitionMount(
  manager: RcloneMountManager,
  spec: S3RcloneSpec,
  controller?: AbortController,
): Promise<string> {
  const mount = await manager.mount(spec, { requester: 'definition', attachments: [], controller });
  return mount.hostDataDir;
}

function rcDirOf(hostDir: string, volumeName: string): string {
  return path.join(hostDir, 'rclone', rcloneVolumeId(volumeName), 'rc');
}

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
      sidecarExits?: () => boolean;
      outOfSpace?: () => boolean;
      bytesUsed?: () => number;
      erroredFiles?: () => number;
      inUse?: () => number;
      lastError?: () => string | undefined;
      probeHandler?: (attempt: number, res: http.ServerResponse) => void;
      logsText?: string;
      outOfSpacePollIntervalMs?: number;
      mountRetryBaseDelayMs?: number;
      getJobSecrets?: () => readonly string[];
      verifyMountPropagation?: () => Promise<void>;
      inspectEnv?: string[];
      inspectLabels?: Record<string, string>;
    } = {},
  ) {
    const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-rclone-mgr-'));
    const servers: http.Server[] = [];
    let startAttempts = 0;

    cleanups.push(async () => {
      for (const s of servers) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
      await fs.rm(hostDir, { recursive: true, force: true });
    });

    const startRcServerAt = async (
      sockPath: string,
      attempt: number,
      expectedAuth?: string,
    ) => {
      const server = http.createServer((req, res) => {
        if (expectedAuth && req.headers.authorization !== expectedAuth) {
          res.writeHead(401);
          res.end('Unauthorized');
          return;
        }
        if (req.url === '/operations/list') {
          if (options.probeHandler) {
            options.probeHandler(attempt, res);
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ list: [] }));
          return;
        }
        if (req.url === '/core/stats') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              bytes: 1024,
              speed: 0,
              lastError: options.lastError?.(),
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            // Real rclone sets inUse=1 on every healthy VFS instance.
            inUse: options.inUse?.() ?? 1,
            diskCache: {
              uploadsInProgress: 0,
              uploadsQueued: 0,
              erroredFiles: options.erroredFiles?.() ?? 0,
              bytesUsed: options.bytesUsed?.() ?? 0,
              outOfSpace: options.outOfSpace?.() ?? false,
            },
          }),
        );
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      servers.push(server);
      return server;
    };

    type RunContainerOpts = {
      Env?: string[];
      HostConfig: { Mounts: Array<{ Source: string; Target: string }> };
    };
    const runContainer = vi.fn(async (createOpts: RunContainerOpts) => {
      startAttempts += 1;
      if (!options.sidecarExits?.()) {
        const rcMount = createOpts.HostConfig.Mounts.find((m) => m.Target === '/rc');
        if (!rcMount) throw new Error('missing /rc mount');
        const rcUser = createOpts.Env?.find((e) => e.startsWith('RCLONE_RC_USER='))?.slice(15);
        const rcPass = createOpts.Env?.find((e) => e.startsWith('RCLONE_RC_PASS='))?.slice(15);
        const expectedAuth =
          rcUser && rcPass
            ? `Basic ${Buffer.from(`${rcUser}:${rcPass}`).toString('base64')}`
            : undefined;
        const sockPath = path.join(rcMount.Source, 'rclone.sock');
        await startRcServerAt(sockPath, startAttempts, expectedAuth);
      }
      return { id: `sidecar-${startAttempts}` };
    });

    const orchestration = {
      name: 'docker',
      createNetwork: vi.fn(async () => undefined),
      doesContainerExist: vi.fn(async () => false),
      stopAndDeleteContainer: vi.fn(async () => undefined),
      hasVolume: vi.fn(async () => false),
      createVolume: vi.fn(async (Name?: string) => ({ Name: Name ?? 'vol' })),
      deleteVolume: vi.fn(async () => undefined),
      resolveHostPath: vi.fn(async (p: string) => p),
      runContainer,
      isContainerExited: vi.fn(async () => options.sidecarExits?.() ?? false),
      getContainer: vi.fn(() => ({
        logs: vi.fn(async () => Buffer.from(options.logsText ?? 'bad credentials')),
        ...(options.inspectEnv || options.inspectLabels
          ? {
              inspect: vi.fn(async () => ({
                State: { Running: !(options.sidecarExits?.() ?? false) },
                Config: { Env: options.inspectEnv, Labels: options.inspectLabels },
              })),
            }
          : {}),
      })),
      getContainersByLabels: vi.fn(async () => []),
      listContainersByLabels: vi.fn(async () => []),
    } as unknown as ContainerOrchestrationInterface;

    const pullImage = vi.fn(async () => undefined);
    const reclaimSpace = vi.fn(async () => ({ evicted: 0, freedBytes: 0 }));
    const reports: Array<{ level: RcloneLogLevel; message: string }> = [];
    const nodeErrors: JobRuntimeErrorReport[] = [];
    const manager = new RcloneMountManager(orchestration, pullImage, {
      jobId: 'job-123',
      hostDir,
      config: {
        image: 'rclone/rclone:1.68.2',
        cacheMaxSize: '1G',
        minFreeSpace: '5G',
      },
      reclaimSpace,
      report: (level, message) => reports.push({ level, message }),
      reportNodeError: (report) => {
        nodeErrors.push(report);
      },
      getJobSecrets: options.getJobSecrets ?? (() => [SPEC.accessKeyId, SPEC.secretAccessKey]),
      outOfSpacePollIntervalMs: options.outOfSpacePollIntervalMs ?? 60_000,
      mountRetryBaseDelayMs: options.mountRetryBaseDelayMs ?? 1,
      verifyMountPropagation: options.verifyMountPropagation ?? (async () => undefined),
    });

    return {
      hostDir,
      manager,
      orchestration,
      pullImage,
      runContainer,
      reclaimSpace,
      reports,
      nodeErrors,
      startRcServerAt,
    };
  }

  it('authenticates RC with per-mount Basic Auth, deduplicates concurrent mounts, reports lifecycle, and cleans up', async () => {
    const { manager, runContainer, orchestration, reclaimSpace, reports } = await createHarness();

    const [path1, path2] = await Promise.all([
      ensureDefinitionMount(manager, SPEC),
      ensureDefinitionMount(manager, SPEC),
    ]);

    expect(reclaimSpace).toHaveBeenCalledTimes(1);
    expect(reclaimSpace).toHaveBeenCalledWith({ neededBytes: 1024 ** 3 });
    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(path1).toBe(path2);
    expect(path1).toMatch(/\/mnt\/\d+\/data$/);

    const unmount = await manager.unmountAll();
    expect(unmount).toEqual({ errors: [] });
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
    expect(reports).toEqual(
      expect.arrayContaining([
        { level: 'process', message: 'Mounting cloud volume "workspace"' },
        { level: 'success', message: 'Mounted cloud volume "workspace"' },
        { level: 'process', message: 'Flushing cloud volume "workspace"' },
        { level: 'success', message: 'Flushed cloud volume "workspace"' },
      ]),
    );
  });

  it('cleans up cache volume if runContainer throws during startup', async () => {
    const { manager, orchestration, runContainer, nodeErrors } = await createHarness();
    runContainer.mockRejectedValueOnce(new Error('invalid mount config: not a shared mount'));

    await expect(ensureDefinitionMount(manager, SPEC)).rejects.toThrow(
      /host storage setup failed on this node/,
    );
    expect(nodeErrors[0]?.error_message).toContain('not a shared mount');
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
  });

  it('retries transient remote probe errors and succeeds on a subsequent attempt', async () => {
    const { manager, runContainer, reports } = await createHarness({
      probeHandler: (attempt, res) => {
        if (attempt === 1) {
          res.writeHead(503);
          res.end('503 SlowDown');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ list: [] }));
      },
    });

    const mountPath = await ensureDefinitionMount(manager, SPEC);
    expect(mountPath).toMatch(/\/mnt\/\d+\/data$/);
    expect(runContainer).toHaveBeenCalledTimes(2);
    expect(reports.some((r) => r.message.includes('retrying'))).toBe(true);

    await manager.unmountAll();
  });

  it('runs reactive disk reclamation before retrying when mount hits ENOSPC', async () => {
    const { manager, orchestration, reclaimSpace, runContainer } = await createHarness();
    vi.mocked(orchestration.createVolume)
      .mockRejectedValueOnce(new Error('ENOSPC: no space left on device'))
      .mockResolvedValueOnce({ Name: 'vol' } as never);

    await ensureDefinitionMount(manager, SPEC);

    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(reclaimSpace).toHaveBeenCalledWith({ forceEvictOne: true });
    await manager.unmountAll();
  });

  it('fails fast without retrying on permanent auth errors, wraps in OperationError, and reports raw error to node', async () => {
    const { manager, runContainer, orchestration, reports, nodeErrors } = await createHarness({
      probeHandler: (_attempt, res) => {
        res.writeHead(500);
        res.end(
          `AccessDenied for key ${SPEC.accessKeyId} with secret ${SPEC.secretAccessKey}`,
        );
      },
    });

    let caught: unknown;
    try {
      await ensureDefinitionMount(manager, SPEC);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OperationError);
    expect((caught as OperationError).eventType).toBe('resource-error');
    expect((caught as Error).message).toBe(
      'Failed to mount cloud volume "workspace": access denied. Check that your S3 credentials have permission to access the bucket.',
    );
    expect((caught as Error).message).not.toContain('rclone');
    expect((caught as Error).message).not.toContain(SPEC.accessKeyId);
    expect((caught as Error).message).not.toContain(SPEC.secretAccessKey);
    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(
      reports.some((r) => r.level === 'error' && !r.message.includes(SPEC.secretAccessKey)),
    ).toBe(true);
    expect(nodeErrors).toHaveLength(1);
    expect(nodeErrors[0].error_type).toBe('cloudVolumeMount');
    expect(nodeErrors[0].error_message).toContain('AccessDenied');
    expect(nodeErrors[0].error_message).not.toContain(SPEC.accessKeyId);
    expect(nodeErrors[0].error_message).not.toContain(SPEC.secretAccessKey);
  });

  it('does not log a spurious error when caller aborts ensureMount cleanly', async () => {
    const { manager, reports } = await createHarness();
    const controller = new AbortController();
    controller.abort('stopped');

    await expect(ensureDefinitionMount(manager, SPEC, controller)).rejects.toThrow(/aborted: stopped/);
    expect(reports.some((r) => r.level === 'error')).toBe(false);
  });

  it('aborts an in-flight ensureMount cleanly when unmountAll is called concurrently', async () => {
    const { manager, pullImage, runContainer } = await createHarness();
    let releasePull!: () => void;
    pullImage.mockImplementationOnce(
      (_img, opts) =>
        new Promise<void>((_resolve, reject) => {
          opts?.controller?.signal.addEventListener('abort', () => reject(new Error('aborted')));
          releasePull = () => reject(new Error('aborted'));
        }),
    );

    const mountPromise = ensureDefinitionMount(manager, SPEC).catch((err) => err);
    await vi.waitFor(() => expect(pullImage).toHaveBeenCalledTimes(1));

    const unmountReport = await manager.unmountAll();
    releasePull();
    const mountResult = await mountPromise;

    expect(unmountReport).toEqual({ errors: [] });
    expect(mountResult).toBeInstanceOf(Error);
    expect(runContainer).not.toHaveBeenCalled();
  });

  it('fails fast with user-readable error and reports sanitized container logs when sidecar exits early', async () => {
    const { manager, orchestration, nodeErrors } = await createHarness({
      sidecarExits: () => true,
      logsText: JSON.stringify({
        level: 'error',
        msg: `bad credentials for ${SPEC.secretAccessKey}`,
      }),
    });

    await expect(ensureDefinitionMount(manager, SPEC)).rejects.toThrow(/authentication failed/);
    await expect(ensureDefinitionMount(manager, SPEC)).rejects.not.toThrow(SPEC.secretAccessKey);
    expect(nodeErrors[0]?.error_message).toContain('bad credentials for [REDACTED]');
    expect(nodeErrors[0]?.error_message).not.toContain(SPEC.secretAccessKey);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalled();
    expect(orchestration.deleteVolume).toHaveBeenCalled();
  });

  it('detects an unhealthy cached sidecar mid-job and remounts cleanly, at a mountpoint of its own', async () => {
    let exitOnce = false;
    const { manager, runContainer } = await createHarness({
      sidecarExits: () => {
        const exited = exitOnce;
        exitOnce = false;
        return exited;
      },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const first = await ensureDefinitionMount(manager, SPEC);
    expect(runContainer).toHaveBeenCalledTimes(1);

    exitOnce = true;
    vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));
    const replaced = await ensureDefinitionMount(manager, SPEC);
    vi.useRealTimers();

    expect(runContainer).toHaveBeenCalledTimes(2);
    expect(replaced).not.toBe(first);
    await manager.unmountAll();
  });

  it('adopts the running healthy sidecar an earlier job-runtime process left for the same name and configuration', async () => {
    const { hostDir, manager, orchestration, runContainer, startRcServerAt } = await createHarness({
      inspectLabels: {
        [RCLONE_MOUNT_ID_LABEL]: rcloneMountId(SPEC),
        [RCLONE_MOUNTED_AT_LABEL]: MOUNTED_AT,
      },
    });
    const rcDir = rcDirOf(hostDir, SPEC.volumeName);
    await fs.mkdir(rcDir, { recursive: true });
    await recordLiveAttachments(rcDir, [LIVE]);
    const persisted = { user: 'nosana', pass: 'persisted-pass' };
    await fs.writeFile(path.join(rcDir, RC_AUTH_FILE_NAME), JSON.stringify(persisted));
    const expectedAuth = `Basic ${Buffer.from(`${persisted.user}:${persisted.pass}`).toString('base64')}`;
    await startRcServerAt(path.join(rcDir, 'rclone.sock'), 0, expectedAuth);

    vi.mocked(orchestration.doesContainerExist).mockResolvedValue(true);

    const mount = await manager.mount(SPEC, { requester: 'live', attachments: [LIVE] });
    expect(mount.hostDataDir).toBe(
      path.join(hostDir, 'rclone', rcloneVolumeId(SPEC.volumeName), 'mnt', String(Date.parse(MOUNTED_AT)), 'data'),
    );
    expect(mount.mountedAt).toBe(MOUNTED_AT);
    expect(mount.attachments).toEqual([LIVE]);
    expect(runContainer).not.toHaveBeenCalled();

    await manager.unmountAll();
  });

  it('redacts job secrets and reports raw flush errors when flushing recovered untracked sidecars in unmountAll', async () => {
    const { hostDir, manager, orchestration, startRcServerAt, reports, nodeErrors } =
      await createHarness({
        erroredFiles: () => 2,
        lastError: () => `AccessDenied with ${SPEC.secretAccessKey}`,
      });

    await ensureDefinitionMount(manager, SPEC);

    const extraRcDir = rcDirOf(hostDir, 'recovered-vol');
    await fs.mkdir(extraRcDir, { recursive: true });
    const extraAuth = { user: 'nosana', pass: 'extra-rc-pass' };
    await fs.writeFile(path.join(extraRcDir, RC_AUTH_FILE_NAME), JSON.stringify(extraAuth));
    const expectedExtraHeader = `Basic ${Buffer.from(`${extraAuth.user}:${extraAuth.pass}`).toString('base64')}`;
    await startRcServerAt(path.join(extraRcDir, 'rclone.sock'), 99, expectedExtraHeader);
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValueOnce([
      {
        Id: 'recovered-1',
        Labels: {
          [RCLONE_MOUNT_ID_LABEL]: 'deadbeef1234',
          [RCLONE_VOLUME_NAME_LABEL]: 'recovered-vol',
          [RCLONE_MOUNTED_AT_LABEL]: MOUNTED_AT,
        },
      } as never,
    ]);

    const report = await manager.unmountAll();

    expect(report.errors).toHaveLength(2);
    expect(report.errors[0]).toContain('Cloud volume "workspace" failed to finish uploading');
    expect(report.errors[0]).toContain('cause: access denied');
    expect(report.errors[0]).not.toContain(SPEC.secretAccessKey);
    expect(report.errors[1]).toContain('Cloud volume "recovered-vol" failed to finish uploading');
    expect(report.errors[1]).not.toContain(SPEC.secretAccessKey);
    expect(reports.some((r) => r.level === 'error' && r.message.includes('recovered-vol'))).toBe(
      true,
    );
    expect(nodeErrors.filter((e) => e.error_type === 'cloudVolumeFlush')).toHaveLength(2);
    expect(nodeErrors.every((e) => !e.error_message.includes(SPEC.secretAccessKey))).toBe(true);
  });

  it('uses threshold reclamation (neededBytes, never unconditional forceEvictOne) when VFS reports outOfSpace mid-job', async () => {
    let outOfSpace = false;
    const { manager, reclaimSpace } = await createHarness({
      outOfSpace: () => outOfSpace,
      outOfSpacePollIntervalMs: 25,
    });

    await ensureDefinitionMount(manager, SPEC);
    expect(reclaimSpace).toHaveBeenCalledTimes(1);

    outOfSpace = true;
    await vi.waitFor(() => {
      expect(reclaimSpace.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(reclaimSpace).toHaveBeenLastCalledWith({ neededBytes: 1024 ** 3 });
    expect(reclaimSpace).not.toHaveBeenCalledWith({ forceEvictOne: true });

    await manager.unmountAll();
  });

  it('triggers threshold reclamation while VFS cache holds data mid-job', async () => {
    let bytesUsed = 0;
    const { manager, reclaimSpace } = await createHarness({
      bytesUsed: () => bytesUsed,
      outOfSpacePollIntervalMs: 25,
    });

    await ensureDefinitionMount(manager, SPEC);
    expect(reclaimSpace).toHaveBeenCalledTimes(1);

    bytesUsed = 64 * 1024 * 1024;
    await vi.waitFor(() => {
      expect(reclaimSpace).toHaveBeenCalledWith({});
    });

    await manager.unmountAll();
  });

  it('fails fast and cleans up when FUSE mount does not propagate to the host path', async () => {
    const { manager, runContainer, orchestration, nodeErrors } = await createHarness({
      verifyMountPropagation: async () => {
        throw new Error(
          'rclone FUSE mount did not propagate to host path "/root/.nosana/jobs/j/mnt/data" (found filesystem "ext4"); parent mount is not a shared mount',
        );
      },
    });

    await expect(ensureDefinitionMount(manager, SPEC)).rejects.toThrow(
      /host storage setup failed on this node/,
    );
    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
    expect(nodeErrors[0]?.error_message).toContain('not a shared mount');
  });

  it('recovers secrets from sidecar env on restart so flush errors stay redacted, and wraps permanent auth errors of a live mount as RclonePermanentMountError', async () => {
    const apiSecret = 'api-only-secret-xyz';
    const { hostDir, manager, orchestration, startRcServerAt } = await createHarness({
      erroredFiles: () => 1,
      lastError: () => `AccessDenied using ${apiSecret}`,
      getJobSecrets: () => [],
      inspectEnv: [
        'RCLONE_CONFIG_REMOTE_ACCESS_KEY_ID=API_KEY',
        `RCLONE_CONFIG_REMOTE_SECRET_ACCESS_KEY=${apiSecret}`,
      ],
    });

    const rcDir = rcDirOf(hostDir, 'recovered-api');
    await fs.mkdir(rcDir, { recursive: true });
    await startRcServerAt(path.join(rcDir, 'rclone.sock'), 99);
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValueOnce([
      {
        Id: 'recovered-api-container',
        Labels: {
          [RCLONE_MOUNT_ID_LABEL]: 'feedface1234',
          [RCLONE_VOLUME_NAME_LABEL]: 'recovered-api',
          [RCLONE_MOUNTED_AT_LABEL]: MOUNTED_AT,
        },
      } as never,
    ]);

    const report = await manager.unmountAll();
    expect(report.errors[0]).toContain('failed to finish uploading');
    expect(report.errors[0]).not.toContain(apiSecret);

    const { manager: authFailMgr, reports } = await createHarness({
      probeHandler: (_attempt, res) => {
        res.writeHead(403);
        res.end('AccessDenied');
      },
    });
    await expect(authFailMgr.mount(SPEC, { requester: 'live', attachments: [LIVE] })).rejects.toBeInstanceOf(
      RclonePermanentMountError,
    );
    expect(reports.some((r) => r.level === 'error')).toBe(false);
  });

  it('surfaces flushError on unmount while still tearing down the sidecar', async () => {
    const { manager, orchestration } = await createHarness({
      erroredFiles: () => 1,
      lastError: () => `AccessDenied for ${SPEC.secretAccessKey}`,
    });

    await manager.mount(SPEC, { requester: 'live', attachments: [LIVE] });
    const result = await manager.unmount(SPEC.volumeName);

    expect(result.name).toBe(SPEC.volumeName);
    expect(result.flushed).toBe(false);
    expect(result.flushError).toContain('failed to finish uploading');
    expect(result.flushError).not.toContain(SPEC.secretAccessKey);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
  });

  it('serves one sidecar per volume name, named after it, reused for the same configuration and refused for another', async () => {
    const { hostDir, manager, runContainer } = await createHarness();

    const first = await manager.mount(SPEC, { requester: 'live', attachments: [LIVE] });
    const again = await manager.mount(SPEC, { requester: 'definition', attachments: [] });

    expect(runContainer).toHaveBeenCalledTimes(1);
    const created = runContainer.mock.calls[0]?.[0] as unknown as {
      name: string;
      Labels: Record<string, string>;
      Cmd: string[];
    };
    expect(created.name).toBe(volumeSidecarName('job-123', SPEC.volumeName));
    expect(created.Cmd).toContain('/mnt/rclone/data');
    expect(first.hostDataDir).toBe(
      path.join(hostDir, 'rclone', rcloneVolumeId(SPEC.volumeName), 'mnt', String(Date.parse(first.mountedAt)), 'data'),
    );
    expect(again.hostDataDir).toBe(first.hostDataDir);
    expect(again.attachments).toEqual([]);
    await expect(
      manager.mount({ ...SPEC, remotePath: 'other-bucket' }, { requester: 'live', attachments: [] }),
    ).rejects.toBeInstanceOf(RcloneVolumeConflictError);
    await manager.mount({ ...SPEC, volumeName: 'alias' }, { requester: 'live', attachments: [] });
    expect(runContainer).toHaveBeenCalledTimes(2);

    await manager.unmountAll();
  });

  it('lists the volumes served, with the attachments last recorded, and records the live ones for a restart', async () => {
    const { hostDir, manager } = await createHarness();
    await manager.mount({ ...SPEC, volumeName: 'b' }, { requester: 'definition', attachments: [] });
    await manager.mount({ ...SPEC, volumeName: 'a' }, { requester: 'live', attachments: [LIVE] });
    await expect(readLiveAttachments(rcDirOf(hostDir, 'a'))).resolves.toEqual([LIVE]);

    await manager.setAttachments('b', [{ ...LIVE, kind: 'definition' }]);
    await manager.setAttachments('a', []);

    expect((await manager.list()).map(({ volumeName, attachments }) => [volumeName, attachments])).toEqual([
      ['a', []],
      ['b', [{ ...LIVE, kind: 'definition' }]],
    ]);
    await expect(readLiveAttachments(rcDirOf(hostDir, 'a'))).resolves.toEqual([]);
    await expect(readLiveAttachments(rcDirOf(hostDir, 'b'))).resolves.toEqual([]);
    await expect(manager.setAttachments('missing', [])).rejects.toBeInstanceOf(RcloneVolumeNotFoundError);
    await manager.unmountAll();
  });

  it('unmounts a volume, keeping its mountpoint for containers created with a bind of it, and counts it until done', async () => {
    const { hostDir, manager, orchestration } = await createHarness();
    const mount = await manager.mount(SPEC, { requester: 'definition', attachments: [] });
    let releaseTeardown!: () => void;
    vi.mocked(orchestration.stopAndDeleteContainer).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseTeardown = () => resolve(undefined);
        }),
    );

    const unmounting = manager.unmount(SPEC.volumeName);
    await vi.waitFor(() => expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1));
    expect(manager.volumeNames()).toEqual(new Set([SPEC.volumeName]));
    await expect(manager.find(SPEC.volumeName)).resolves.toBeUndefined();
    vi.mocked(orchestration.isContainerExited).mockResolvedValue(true);
    releaseTeardown();

    await expect(unmounting).resolves.toEqual({ name: SPEC.volumeName, flushed: true });
    expect(manager.volumeNames()).toEqual(new Set());
    await expect(fs.stat(mount.localMntData)).resolves.toBeDefined();
    await expect(fs.stat(rcDirOf(hostDir, SPEC.volumeName))).rejects.toThrow();
    await expect(manager.unmount(SPEC.volumeName)).rejects.toBeInstanceOf(RcloneVolumeNotFoundError);
  });

  it('takes up the live attachments of a sidecar an earlier process left running', async () => {
    const { hostDir, manager, orchestration, startRcServerAt } = await createHarness();
    const rcDir = await mkdirp(rcDirOf(hostDir, 'datasets'));
    await recordLiveAttachments(rcDir, [LIVE]);
    await startRcServerAt(path.join(rcDir, 'rclone.sock'), 99);
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValue([
      {
        Id: 'left-running',
        Labels: {
          [RCLONE_MOUNT_ID_LABEL]: 'feedface1234',
          [RCLONE_VOLUME_NAME_LABEL]: 'datasets',
          [RCLONE_MOUNTED_AT_LABEL]: MOUNTED_AT,
        },
      } as never,
    ]);

    await expect(manager.find('datasets')).resolves.toMatchObject({
      mountId: 'feedface1234',
      mountedAt: MOUNTED_AT,
      attachments: [LIVE],
    });
    expect(manager.volumeNames()).toEqual(new Set(['datasets']));
    await manager.unmountAll();
  });
});

async function mkdirp(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
