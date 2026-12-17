import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperationError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { JobRuntimeErrorReport } from '../../../host/contract.js';
import {
  CONTAINER_VOLUMES_ROOT,
  RC_AUTH_FILE_NAME,
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNTED_AT_LABEL,
  RCLONE_VOLUME_NAME_LABEL,
  RCLONE_VOLUME_OPS_LABEL,
  RCLONE_VOLUME_READONLY_LABEL,
  RCLONE_VOLUME_SOURCE_LABEL,
  RclonePermanentMountError,
  RcloneStagingUnsupportedError,
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  RcloneVolumeNotFoundError,
  type RcloneLogLevel,
} from '../rcloneConfig.js';
import { RcloneMountManager } from '../RcloneMountManager.js';
import { opStagingDirKey, serializeOpTargetsLabel } from '../rcloneOpTargets.js';
import type { StagingCapability } from '../rcloneStagingCapability.js';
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
      maxHotVolumes?: number;
      getJobSecrets?: () => readonly string[];
      verifyMountPropagation?: () => Promise<void>;
      checkStagingSupport?: () => Promise<StagingCapability>;
      inspectEnv?: string[];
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
        ...(options.inspectEnv
          ? {
              inspect: vi.fn(async () => ({
                State: { Running: !(options.sidecarExits?.() ?? false) },
                Config: { Env: options.inspectEnv },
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
      maxHotVolumes: options.maxHotVolumes,
      verifyMountPropagation: options.verifyMountPropagation ?? (async () => undefined),
      checkStagingSupport: options.checkStagingSupport ?? (async () => ({ supported: true })),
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
      manager.ensureMount(SPEC),
      manager.ensureMount(SPEC),
    ]);

    expect(reclaimSpace).toHaveBeenCalledTimes(1);
    expect(reclaimSpace).toHaveBeenCalledWith({ neededBytes: 1024 ** 3 });
    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(path1).toBe(path2);
    expect(path1).toMatch(/\/mnt\/data$/);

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

    await expect(manager.ensureMount(SPEC)).rejects.toThrow(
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

    const mountPath = await manager.ensureMount(SPEC);
    expect(mountPath).toMatch(/\/mnt\/data$/);
    expect(runContainer).toHaveBeenCalledTimes(2);
    expect(reports.some((r) => r.message.includes('retrying'))).toBe(true);

    await manager.unmountAll();
  });

  it('runs reactive disk reclamation before retrying when mount hits ENOSPC', async () => {
    const { manager, orchestration, reclaimSpace, runContainer } = await createHarness();
    vi.mocked(orchestration.createVolume)
      .mockRejectedValueOnce(new Error('ENOSPC: no space left on device'))
      .mockResolvedValueOnce({ Name: 'vol' } as never);

    await manager.ensureMount(SPEC);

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
      await manager.ensureMount(SPEC);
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

    await expect(manager.ensureMount(SPEC, controller)).rejects.toThrow(/aborted: stopped/);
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

    const mountPromise = manager.ensureMount(SPEC).catch((err) => err);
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

    await expect(manager.ensureMount(SPEC)).rejects.toThrow(/authentication failed/);
    await expect(manager.ensureMount(SPEC)).rejects.not.toThrow(SPEC.secretAccessKey);
    expect(nodeErrors[0]?.error_message).toContain('bad credentials for [REDACTED]');
    expect(nodeErrors[0]?.error_message).not.toContain(SPEC.secretAccessKey);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalled();
    expect(orchestration.deleteVolume).toHaveBeenCalled();
  });

  it('detects an unhealthy cached sidecar mid-job and remounts cleanly', async () => {
    let exited = false;
    const { manager, runContainer } = await createHarness({
      sidecarExits: () => exited,
    });

    await manager.ensureMount(SPEC);
    expect(runContainer).toHaveBeenCalledTimes(1);

    exited = true;
    const ensurePromise = manager.ensureMount(SPEC);
    exited = false;
    await ensurePromise;

    expect(runContainer).toHaveBeenCalledTimes(2);
    await manager.unmountAll();
  });

  it('adopts an already-running healthy sidecar across job-runtime restarts via adoptMounts and ensureMount', async () => {
    const { hostDir, manager, orchestration, runContainer, startRcServerAt } = await createHarness();
    const mountId = rcloneMountId(SPEC);
    const rcDir = path.join(hostDir, 'rclone', mountId, 'rc');
    await fs.mkdir(rcDir, { recursive: true });
    const persisted = { user: 'nosana', pass: 'persisted-pass' };
    await fs.writeFile(path.join(rcDir, RC_AUTH_FILE_NAME), JSON.stringify(persisted));
    const expectedAuth = `Basic ${Buffer.from(`${persisted.user}:${persisted.pass}`).toString('base64')}`;
    await startRcServerAt(path.join(rcDir, 'rclone.sock'), 0, expectedAuth);

    vi.mocked(orchestration.doesContainerExist).mockResolvedValue(true);

    await manager.adoptMounts([SPEC]);
    const mountPath = await manager.ensureMount(SPEC);
    expect(mountPath).toMatch(/\/mnt\/data$/);
    expect(runContainer).not.toHaveBeenCalled();

    await manager.unmountAll();
  });

  it('redacts job secrets and reports raw flush errors when flushing recovered untracked sidecars in unmountAll', async () => {
    const { hostDir, manager, orchestration, startRcServerAt, reports, nodeErrors } =
      await createHarness({
        erroredFiles: () => 2,
        lastError: () => `AccessDenied with ${SPEC.secretAccessKey}`,
      });

    await manager.ensureMount(SPEC);

    const extraRcDir = path.join(hostDir, 'rclone', 'deadbeef1234', 'rc');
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

    await manager.ensureMount(SPEC);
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

    await manager.ensureMount(SPEC);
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

    await expect(manager.ensureMount(SPEC)).rejects.toThrow(
      /host storage setup failed on this node/,
    );
    expect(runContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
    expect(nodeErrors[0]?.error_message).toContain('not a shared mount');
  });

  it('creates and caches per-op staging directories', async () => {
    const { hostDir, manager, orchestration } = await createHarness();

    const first = await manager.ensureStagingRoot('trainer');
    const second = await manager.ensureStagingRoot('trainer');
    const evalDir = await manager.ensureStagingRoot('evaluator');

    const expectedTrainer = path.join(hostDir, 'volumes', opStagingDirKey('trainer'));
    const expectedEval = path.join(hostDir, 'volumes', opStagingDirKey('evaluator'));
    expect(first).toBe(expectedTrainer);
    expect(second).toBe(expectedTrainer);
    expect(evalDir).toBe(expectedEval);
    expect(orchestration.resolveHostPath).toHaveBeenCalled();
    await expect(fs.stat(expectedTrainer)).resolves.toBeDefined();
    await expect(fs.stat(expectedEval)).resolves.toBeDefined();
  });

  it('keeps job-definition mounts isolated from API staging, supports per-op live mount/list/unmount, rejects target overlaps, and keys cache volumes by mountId', async () => {
    const { manager, orchestration, runContainer } = await createHarness();
    const trainerOp = {
      id: 'trainer',
      target: 'datasets',
      opDirKey: opStagingDirKey('trainer'),
      readonly: false,
    };
    const evalOp = {
      id: 'evaluator',
      target: 'eval-data',
      opDirKey: opStagingDirKey('evaluator'),
      readonly: true,
    };
    const apiSpec: S3RcloneSpec = {
      ...SPEC,
      volumeName: 'datasets',
      remotePath: 'other-bucket/datasets',
      ops: [trainerOp, evalOp],
    };

    const defPath = await manager.ensureMount(SPEC);
    expect(defPath).toMatch(/\/rclone\/[a-f0-9]{12}\/mnt\/data$/);

    const firstMount = await manager.mountVolume(apiSpec, { source: 'api' });
    expect(firstMount.alreadyMounted).toBe(false);
    expect(firstMount.hostDataDir).toMatch(/\/rclone\/a[a-f0-9]{11}\/mnt\/data$/);
    // H1: API sidecar binds only the selected ops' staging directories, never the full volumes root.
    const apiSidecarMounts = runContainer.mock.calls[1]?.[0]?.HostConfig?.Mounts ?? [];
    const volumeBinds = apiSidecarMounts.filter(
      (m: { Target?: string }) => m.Target?.startsWith('/volumes/'),
    );
    expect(volumeBinds.map((m: { Target?: string }) => m.Target)).toEqual([
      `/volumes/${opStagingDirKey('evaluator')}`,
      `/volumes/${opStagingDirKey('trainer')}`,
    ]);
    expect(apiSidecarMounts.some((m: { Target?: string }) => m.Target === '/volumes')).toBe(false);
    expect(firstMount.volume).toMatchObject({
      name: 'datasets',
      type: 's3',
      ops: [
        {
          id: 'evaluator',
          target: 'eval-data',
          path: `${CONTAINER_VOLUMES_ROOT}/eval-data`,
          readonly: true,
        },
        {
          id: 'trainer',
          target: 'datasets',
          path: `${CONTAINER_VOLUMES_ROOT}/datasets`,
          readonly: false,
        },
      ],
    });

    // Idempotent retry with identical spec + ops returns alreadyMounted=true.
    const retryMount = await manager.mountVolume(apiSpec, { source: 'api' });
    expect(retryMount.alreadyMounted).toBe(true);
    expect(runContainer).toHaveBeenCalledTimes(2);

    // Different bucket or different op permissions under the same name -> 409 conflict.
    await expect(
      manager.mountVolume({ ...apiSpec, remotePath: 'different-bucket/other' }, { source: 'api' }),
    ).rejects.toBeInstanceOf(RcloneVolumeConflictError);
    await expect(
      manager.mountVolume(
        { ...apiSpec, ops: [{ ...trainerOp, readonly: true }] },
        { source: 'api' },
      ),
    ).rejects.toBeInstanceOf(RcloneVolumeConflictError);

    // Different volume name targeting an overlapping path on the same op -> 409 conflict.
    await expect(
      manager.mountVolume(
        {
          ...SPEC,
          volumeName: 'overlapping',
          remotePath: 'third-bucket/other',
          ops: [{ ...trainerOp, target: 'datasets/sub' }],
        },
        { source: 'api' },
      ),
    ).rejects.toBeInstanceOf(RcloneVolumeConflictError);

    // Job-definition volumes cannot be unmounted through the API path.
    await expect(manager.unmountVolume(SPEC.volumeName)).rejects.toBeInstanceOf(
      RcloneVolumeNotFoundError,
    );

    const recoveredOp = {
      id: 'trainer',
      target: 'recovered',
      opDirKey: opStagingDirKey('trainer'),
      readonly: false,
    };
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValueOnce([
      {
        Id: 'recovered-api',
        Labels: {
          [RCLONE_MOUNT_ID_LABEL]: 'abcdef123456',
          [RCLONE_VOLUME_NAME_LABEL]: 'recovered',
          [RCLONE_VOLUME_SOURCE_LABEL]: 'api',
          [RCLONE_VOLUME_READONLY_LABEL]: 'false',
          [RCLONE_VOLUME_OPS_LABEL]: serializeOpTargetsLabel([recoveredOp]),
          [RCLONE_MOUNTED_AT_LABEL]: '2026-12-17T09:00:00.000Z',
        },
      } as never,
    ]);
    const listed = await manager.listMounts();
    expect(listed.map((v) => ({ name: v.name, ops: v.ops }))).toEqual([
      {
        name: 'datasets',
        ops: [
          { id: 'evaluator', target: 'eval-data', path: `${CONTAINER_VOLUMES_ROOT}/eval-data`, readonly: true },
          { id: 'trainer', target: 'datasets', path: `${CONTAINER_VOLUMES_ROOT}/datasets`, readonly: false },
        ],
      },
      {
        name: 'recovered',
        ops: [
          { id: 'trainer', target: 'recovered', path: `${CONTAINER_VOLUMES_ROOT}/recovered`, readonly: false },
        ],
      },
    ]);
    expect(listed[1]?.mountedAt).toBe('2026-12-17T09:00:00.000Z');

    const unmounted = await manager.unmountVolume('datasets');
    expect(unmounted).toEqual({ name: 'datasets', flushed: true });
    await expect(manager.unmountVolume('datasets')).rejects.toBeInstanceOf(RcloneVolumeNotFoundError);

    // Remounting the same name with a different bucket creates a distinct cache volume keyed by mountId.
    const nextSpec: S3RcloneSpec = { ...apiSpec, remotePath: 'third-bucket/datasets' };
    await manager.mountVolume(nextSpec, { source: 'api' });
    const createdVolumes = vi.mocked(orchestration.createVolume).mock.calls.map(([name]) => name);
    expect(createdVolumes).toContain(`rclone-cache-job-123-${rcloneMountId(apiSpec)}`);
    expect(createdVolumes).toContain(`rclone-cache-job-123-${rcloneMountId(nextSpec)}`);

    await manager.unmountAll();
  });

  it('does not re-add a volume being unmounted and rejects overlapping POST or cap overflow while DELETE is flushing', async () => {
    let releaseTeardown!: () => void;
    const { manager, orchestration } = await createHarness({ maxHotVolumes: 1 });
    const trainerOp = {
      id: 'trainer',
      target: 'datasets',
      opDirKey: opStagingDirKey('trainer'),
      readonly: false,
    };
    const specA: S3RcloneSpec = { ...SPEC, volumeName: 'vol-a', ops: [trainerOp] };
    await manager.mountVolume(specA, { source: 'api' });

    vi.mocked(orchestration.stopAndDeleteContainer).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseTeardown = resolve;
        }),
    );
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValue([
      {
        Id: 'sidecar-1',
        Labels: {
          [RCLONE_MOUNT_ID_LABEL]: rcloneMountId(specA),
          [RCLONE_VOLUME_NAME_LABEL]: specA.volumeName,
          [RCLONE_VOLUME_SOURCE_LABEL]: 'api',
          [RCLONE_VOLUME_READONLY_LABEL]: 'false',
          [RCLONE_VOLUME_OPS_LABEL]: serializeOpTargetsLabel([trainerOp]),
        },
      } as never,
    ]);

    const unmountPromise = manager.unmountVolume(specA.volumeName);
    await vi.waitFor(() => expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1));

    // Concurrent GET /volumes while teardown is in progress must NOT re-adopt it.
    expect(await manager.listMounts()).toEqual([]);

    // Concurrent POST of another volume while DELETE is still flushing counts toward cap (429)...
    await expect(
      manager.mountVolume(
        {
          ...SPEC,
          volumeName: 'vol-b',
          remotePath: 'other/b',
          ops: [{ id: 'evaluator', target: 'other', opDirKey: opStagingDirKey('evaluator'), readonly: false }],
        },
        { source: 'api' },
      ),
    ).rejects.toBeInstanceOf(RcloneVolumeLimitError);

    releaseTeardown();
    expect(await unmountPromise).toEqual({ name: specA.volumeName, flushed: true });
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValue([]);
    expect(await manager.listMounts()).toEqual([]);

    // Now test overlap conflict (409) specifically with headroom in maxHotVolumes.
    const { manager: mgr2, orchestration: orch2 } = await createHarness({ maxHotVolumes: 5 });
    let releaseSecond!: () => void;
    await mgr2.mountVolume(specA, { source: 'api' });
    vi.mocked(orch2.stopAndDeleteContainer).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    const delA = mgr2.unmountVolume(specA.volumeName);
    await vi.waitFor(() => expect(orch2.stopAndDeleteContainer).toHaveBeenCalledTimes(1));

    const specB: S3RcloneSpec = { ...SPEC, volumeName: 'vol-b', remotePath: 'other/b', ops: [trainerOp] };
    await expect(mgr2.mountVolume(specB, { source: 'api' })).rejects.toBeInstanceOf(
      RcloneVolumeConflictError,
    );

    releaseSecond();
    await delA;
    // Once DELETE A finishes, mounting B at the same target succeeds.
    const mountedB = await mgr2.mountVolume(specB, { source: 'api' });
    expect(mountedB.volume.name).toBe('vol-b');
    await mgr2.unmountAll();
  });

  it('enforces maxHotVolumes atomically across concurrent POST mounts and gates unsupported hosts', async () => {
    const { manager: capped } = await createHarness({ maxHotVolumes: 2 });
    const results = await Promise.allSettled([
      capped.mountVolume({ ...SPEC, volumeName: 'vol-a', remotePath: 'b/a' }, { source: 'api' }),
      capped.mountVolume({ ...SPEC, volumeName: 'vol-b', remotePath: 'b/b' }, { source: 'api' }),
      capped.mountVolume({ ...SPEC, volumeName: 'vol-c', remotePath: 'b/c' }, { source: 'api' }),
      capped.mountVolume({ ...SPEC, volumeName: 'vol-d', remotePath: 'b/d' }, { source: 'api' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(RcloneVolumeLimitError);
    }
    await capped.unmountAll();

    const { manager: unsupported } = await createHarness({
      checkStagingSupport: async () => ({ supported: false, reason: 'TEE unsupported' }),
    });
    expect(await unsupported.ensureStagingRoot('trainer')).toBeUndefined();
    await expect(unsupported.mountVolume(SPEC, { source: 'api' })).rejects.toBeInstanceOf(
      RcloneStagingUnsupportedError,
    );
    await expect(unsupported.listMounts()).rejects.toBeInstanceOf(RcloneStagingUnsupportedError);
    await expect(unsupported.unmountVolume('workspace')).rejects.toBeInstanceOf(
      RcloneStagingUnsupportedError,
    );
  });

  it('recovers API secrets from sidecar env on restart so flush errors stay redacted, and wraps permanent API auth errors as RclonePermanentMountError', async () => {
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

    const apiVolId = rcloneVolumeId('recovered-api');
    const rcDir = path.join(hostDir, 'rclone', `a${apiVolId.slice(0, 11)}`, 'rc');
    await fs.mkdir(rcDir, { recursive: true });
    await startRcServerAt(path.join(rcDir, 'rclone.sock'), 99);
    vi.mocked(orchestration.listContainersByLabels).mockResolvedValueOnce([
      {
        Id: 'recovered-api-container',
        Labels: {
          [RCLONE_MOUNT_ID_LABEL]: 'feedface1234',
          [RCLONE_VOLUME_NAME_LABEL]: 'recovered-api',
          [RCLONE_VOLUME_SOURCE_LABEL]: 'api',
          [RCLONE_VOLUME_READONLY_LABEL]: 'false',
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
    await expect(authFailMgr.mountVolume(SPEC, { source: 'api' })).rejects.toBeInstanceOf(
      RclonePermanentMountError,
    );
    expect(reports.some((r) => r.level === 'error')).toBe(false);
  });

  it('surfaces flushError on unmountVolume while still tearing down the sidecar', async () => {
    const { manager, orchestration } = await createHarness({
      erroredFiles: () => 1,
      lastError: () => `AccessDenied for ${SPEC.secretAccessKey}`,
    });

    await manager.mountVolume(SPEC, { source: 'api' });
    const result = await manager.unmountVolume(SPEC.volumeName);

    expect(result.name).toBe(SPEC.volumeName);
    expect(result.flushed).toBe(false);
    expect(result.flushError).toContain('failed to finish uploading');
    expect(result.flushError).not.toContain(SPEC.secretAccessKey);
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
  });
});
