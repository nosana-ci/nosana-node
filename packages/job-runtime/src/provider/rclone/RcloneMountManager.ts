import fs from 'node:fs/promises';
import path from 'node:path';
import type { ContainerCreateOptions } from 'dockerode';
import {
  JOB_LABEL,
  parseLogFrames,
  SERVICE_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import { waitForRcloneReady, waitForVfsFlush } from './rcloneRcClient.js';
import {
  buildRcloneEnv,
  buildRcloneMountCmd,
  RCLONE_MOUNT_SERVICE,
  rcloneMountId,
  type RcloneMountConfig,
  type S3RcloneSpec,
} from './rcloneVolumeSpec.js';

const READY_TIMEOUT_MS = 30_000;
const FLUSH_TIMEOUT_MS = 30_000;
const CONTAINER_MOUNT_ROOT = '/mnt/rclone';
const CONTAINER_MOUNT_DATA = '/mnt/rclone/data';
const CONTAINER_CACHE_DIR = '/cache';
const CONTAINER_RC_DIR = '/rc';
const RC_SOCKET_NAME = 'rclone.sock';

type ActiveRcloneMount = {
  mountId: string;
  containerName: string;
  cacheVolumeName: string;
  hostDataDir: string;
  localBaseDir: string;
  localRcSocket: string;
};

/**
 * Manages privileged node-controlled `rclone/rclone` sidecar containers for
 * cloud-backed job volumes. Each sidecar mounts its remote with `rshared`
 * propagation and hands back the host mount path for `JobVolumes` to bind into
 * unprivileged job containers via `rslave`.
 */
export class RcloneMountManager {
  private readonly active = new Map<string, ActiveRcloneMount>();
  private readonly pending = new Map<string, Promise<ActiveRcloneMount>>();

  constructor(
    private readonly orchestration: ContainerOrchestrationInterface,
    private readonly pullImage: (
      image: string,
      options?: { controller?: AbortController },
    ) => Promise<void>,
    private readonly jobId: string,
    private readonly hostDir: string,
    private readonly config: RcloneMountConfig,
  ) {}

  /** Ensures a live rclone mount exists for `spec` and returns its host path. */
  public async ensureMount(
    spec: S3RcloneSpec,
    controller?: AbortController,
  ): Promise<string> {
    const mountId = rcloneMountId(spec);
    const activeMount = await this.ensureSidecar(mountId, spec, controller);
    return activeMount.hostDataDir;
  }

  /** Flushes dirty VFS writes, stops every rclone sidecar, and removes cache volumes and dirs. */
  public async unmountAll(): Promise<void> {
    const mounts = [...this.active.values()];
    this.active.clear();

    await Promise.allSettled(mounts.map((mount) => this.teardownMount(mount)));
    await this.sweepOrphanedSidecars();
    await fs
      .rm(path.join(this.hostDir, 'rclone'), { recursive: true, force: true })
      .catch(() => undefined);
  }

  private ensureSidecar(
    mountId: string,
    spec: S3RcloneSpec,
    controller?: AbortController,
  ): Promise<ActiveRcloneMount> {
    const existing = this.active.get(mountId);
    if (existing) return Promise.resolve(existing);

    const inFlight = this.pending.get(mountId);
    if (inFlight) return inFlight;

    const promise = this.startSidecar(mountId, spec, controller)
      .then((mount) => {
        this.active.set(mountId, mount);
        return mount;
      })
      .finally(() => {
        this.pending.delete(mountId);
      });
    this.pending.set(mountId, promise);
    return promise;
  }

  private async startSidecar(
    mountId: string,
    spec: S3RcloneSpec,
    controller?: AbortController,
  ): Promise<ActiveRcloneMount> {
    await this.pullImage(this.config.image, { controller });
    await this.orchestration.createNetwork('NOSANA_GATEWAY', controller);

    const containerName = `rclone-${this.jobId}-${mountId}`;
    const cacheVolumeName = `rclone-cache-${this.jobId}-${mountId}`;
    const localBaseDir = path.join(this.hostDir, 'rclone', mountId);
    const localMntRoot = path.join(localBaseDir, 'mnt');
    const localMntData = path.join(localMntRoot, 'data');
    const localRcDir = path.join(localBaseDir, 'rc');
    const localRcSocket = path.join(localRcDir, RC_SOCKET_NAME);

    await fs.mkdir(localMntData, { recursive: true });
    await fs.mkdir(localRcDir, { recursive: true });
    await fs.rm(localRcSocket, { force: true });

    if (await this.orchestration.doesContainerExist(containerName)) {
      await this.orchestration.stopAndDeleteContainer(containerName);
    }
    if (!(await this.orchestration.hasVolume(cacheVolumeName))) {
      await this.orchestration.createVolume(cacheVolumeName, controller);
    }

    const [hostMntRoot, hostMntData, hostRcDir] = await Promise.all([
      this.orchestration.resolveHostPath(localMntRoot),
      this.orchestration.resolveHostPath(localMntData),
      this.orchestration.resolveHostPath(localRcDir),
    ]);

    const createOptions = this.buildSidecarCreateOptions(spec, {
      containerName,
      cacheVolumeName,
      hostMntRoot,
      hostRcDir,
    });

    // Do not bind the sidecar to a single operation's AbortController: the
    // mount outlives individual ops and is flushed before stop in unmountAll().
    const container = await this.orchestration.runContainer(createOptions);

    const activeMount: ActiveRcloneMount = {
      mountId,
      containerName,
      cacheVolumeName,
      hostDataDir: hostMntData,
      localBaseDir,
      localRcSocket,
    };

    try {
      await waitForRcloneReady(localRcSocket, {
        timeoutMs: READY_TIMEOUT_MS,
        signal: controller?.signal,
        assertAlive: () => this.assertSidecarRunning(container.id, spec.remotePath),
      });
    } catch (error) {
      await this.teardownMount(activeMount);
      throw error;
    }

    return activeMount;
  }

  private buildSidecarCreateOptions(
    spec: S3RcloneSpec,
    paths: {
      containerName: string;
      cacheVolumeName: string;
      hostMntRoot: string;
      hostRcDir: string;
    },
  ): ContainerCreateOptions {
    return {
      name: paths.containerName,
      Image: this.config.image,
      Entrypoint: ['sh', '-c'],
      Cmd: buildRcloneMountCmd(spec, {
        mountTarget: CONTAINER_MOUNT_DATA,
        cacheDir: CONTAINER_CACHE_DIR,
        cacheMaxSize: this.config.cacheMaxSize,
        rcSocketPath: path.posix.join(CONTAINER_RC_DIR, RC_SOCKET_NAME),
      }),
      Env: buildRcloneEnv(spec),
      Labels: {
        [JOB_LABEL]: this.jobId,
        [SERVICE_LABEL]: RCLONE_MOUNT_SERVICE,
      },
      NetworkingConfig: {
        EndpointsConfig: { NOSANA_GATEWAY: {} },
      },
      HostConfig: {
        NetworkMode: 'bridge',
        Devices: [
          {
            PathOnHost: '/dev/fuse',
            PathInContainer: '/dev/fuse',
            CgroupPermissions: 'rwm',
          },
        ],
        CapAdd: ['SYS_ADMIN'],
        SecurityOpt: ['apparmor:unconfined'],
        Mounts: [
          {
            Type: 'bind',
            Source: paths.hostMntRoot,
            Target: CONTAINER_MOUNT_ROOT,
            BindOptions: { Propagation: 'rshared' },
          },
          {
            Type: 'volume',
            Source: paths.cacheVolumeName,
            Target: CONTAINER_CACHE_DIR,
          },
          {
            Type: 'bind',
            Source: paths.hostRcDir,
            Target: CONTAINER_RC_DIR,
          },
        ],
      },
    };
  }

  private async assertSidecarRunning(
    containerId: string,
    remotePath: string,
  ): Promise<void> {
    if (!(await this.orchestration.isContainerExited(containerId))) return;
    const container = this.orchestration.getContainer(containerId);
    const tail = await container
      .logs({ stdout: true, stderr: true, tail: 20 })
      .then((buf) => this.formatLogs(buf))
      .catch(() => '');
    throw new Error(
      `rclone mount sidecar for ${remotePath} exited before becoming ready${tail ? `: ${tail}` : ''}`,
    );
  }

  private async teardownMount(mount: ActiveRcloneMount): Promise<void> {
    const flushed = await waitForVfsFlush(mount.localRcSocket, {
      timeoutMs: FLUSH_TIMEOUT_MS,
    });
    if (!flushed) {
      console.warn(
        `rclone mount ${mount.containerName} did not report empty upload queue before unmount`,
      );
    }
    await this.orchestration
      .stopAndDeleteContainer(mount.containerName)
      .catch(() => undefined);
    await this.orchestration
      .deleteVolume(mount.cacheVolumeName)
      .catch(() => undefined);
    await fs
      .rm(mount.localBaseDir, { recursive: true, force: true })
      .catch(() => undefined);
  }

  private async sweepOrphanedSidecars(): Promise<void> {
    const containers = await this.orchestration
      .getContainersByLabels(
        [`${JOB_LABEL}=${this.jobId}`, `${SERVICE_LABEL}=${RCLONE_MOUNT_SERVICE}`],
        { all: true },
      )
      .catch(() => []);
    await Promise.allSettled(
      containers.map((container) =>
        this.orchestration.stopAndDeleteContainer(container.id),
      ),
    );
  }

  private formatLogs(buffer: Buffer): string {
    const { logs, rest } = parseLogFrames(buffer);
    if (logs.length > 0) {
      return logs.map((entry) => entry.log).join('').trim();
    }
    return rest.toString('utf8').trim();
  }
}
