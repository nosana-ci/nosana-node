import fs from 'node:fs/promises';
import path from 'node:path';
import type { ContainerCreateOptions } from 'dockerode';
import {
  isInsideContainer,
  JOB_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import {
  RcloneStagingUnsupportedError,
  STAGING_VOLUMES_DIR,
} from './rcloneConfig.js';
import { opStagingDirKey } from './rcloneOpTargets.js';
import { decodeContainerLogs } from './rcloneMountProbe.js';

const MOUNTINFO_PATH = '/proc/self/mountinfo';
const PROBE_TARGET = '/mnt/check';
const PROBE_PIDS_LIMIT = 32;
const PROBE_WAIT_TIMEOUT_MS = 15_000;
const PROBE_MOUNTINFO_CMD = `awk '$5 == "${PROBE_TARGET}" { print }' /proc/self/mountinfo`;
const DEFINITE_UNSHARED_PATTERN = /not a shared(?: or slave)? mount/i;

/**
 * Returns true for OCI runtimes that isolate only the workload container in a
 * separate microVM kernel (`Runtime: 'SEV-SNP'`), where host `rslave` mount
 * propagation cannot cross the VM boundary. Inside a `--cvm` guest or with
 * `SEV-GUEST`, `job-runtime`, rclone sidecars, and workload containers all share
 * the same guest kernel, so propagation works natively.
 */
export function isVmIsolatedContainerRuntime(teeRuntime: string | undefined): boolean {
  return teeRuntime === 'SEV-SNP';
}

export type StagingCapability =
  | { supported: true }
  | { supported: false; reason: string; transient?: boolean };

export type ContainerRslaveProbeParams = {
  orchestration: ContainerOrchestrationInterface;
  pullImage: (image: string) => Promise<void>;
  image: string;
  jobId: string;
};

export type StagingCapabilityDeps = {
  teeRuntime?: string;
  platform?: NodeJS.Platform;
  isContainerized?: () => boolean;
  readMountInfo?: () => Promise<string | undefined>;
  containerProbe?: ContainerRslaveProbeParams;
};

/**
 * Checks whether this runtime can propagate live FUSE mounts into running
 * containers via `ro,rslave` staging.
 *
 * - Per-container VM-isolated runtimes (`SEV-SNP`) cannot receive host Linux
 *   mount propagation across the microVM boundary. Whole-VM CVM / `SEV-GUEST`
 *   jobs share the guest kernel and propagate normally.
 * - Inside a Docker (`/.dockerenv`) or Podman (`/run/.containerenv`) container,
 *   runs a one-shot probe container binding `<hostDir>/volumes` with `rslave`
 *   and verifies `/proc/self/mountinfo` carries a `master:` peer tag (catches
 *   both non-shared Docker hosts and unpatched Podman hosts).
 * - On native Linux hosts, inspects `/proc/self/mountinfo` directly.
 */
export async function checkStagingCapability(
  localVolumesDir: string,
  deps: StagingCapabilityDeps = {},
): Promise<StagingCapability> {
  if (isVmIsolatedContainerRuntime(deps.teeRuntime)) {
    return {
      supported: false,
      reason: `Dynamic volumes are not supported on VM-isolated runtime "${deps.teeRuntime}"`,
    };
  }
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return { supported: true };

  if ((deps.isContainerized ?? isInsideContainer)()) {
    return deps.containerProbe
      ? probeContainerRslaveSupport(localVolumesDir, deps.containerProbe)
      : { supported: true };
  }
  return checkNativeLinuxMountInfo(localVolumesDir, deps.readMountInfo);
}

async function checkNativeLinuxMountInfo(
  localVolumesDir: string,
  readMountInfo: () => Promise<string | undefined> = defaultReadMountInfo,
): Promise<StagingCapability> {
  const mountInfo = await readMountInfo();
  if (!mountInfo || isPathOnPropagatingMount(mountInfo, localVolumesDir)) {
    return { supported: true };
  }
  return {
    supported: false,
    reason: `Host mount for "${localVolumesDir}" is not a shared or slave mount`,
  };
}

/**
 * Runs a short-lived read-only probe container with an `rslave` bind of
 * `localVolumesDir` to verify both Docker mount acceptance and Linux `master:`
 * propagation (covering containerized Docker and Podman runtimes).
 */
export async function probeContainerRslaveSupport(
  localVolumesDir: string,
  params: ContainerRslaveProbeParams,
): Promise<StagingCapability> {
  const { orchestration, pullImage, image, jobId } = params;
  const containerName = `nosana-staging-probe-${jobId}`;
  try {
    await fs.mkdir(localVolumesDir, { recursive: true });
    const hostPath = await orchestration.resolveHostPath(localVolumesDir);
    await pullImage(image);
    if (await orchestration.doesContainerExist(containerName).catch(() => false)) {
      await orchestration.stopAndDeleteContainer(containerName).catch(() => undefined);
    }

    const container = await orchestration.runContainer(
      buildStagingProbeOptions(image, hostPath, containerName, jobId),
    );
    try {
      await waitWithTimeout(container.wait(), PROBE_WAIT_TIMEOUT_MS);
      const logs = decodeContainerLogs(
        await container.logs({ stdout: true, stderr: true }),
      );
      if (!isPathOnPropagatingMount(logs, PROBE_TARGET)) {
        return {
          supported: false,
          reason: `Host mount for "${hostPath}" did not propagate as rslave inside probe container`,
        };
      }
      return { supported: true };
    } finally {
      await orchestration.stopAndDeleteContainer(container.id).catch(() => undefined);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      supported: false,
      reason: `Host mount propagation probe failed: ${reason}`,
      transient: !DEFINITE_UNSHARED_PATTERN.test(reason),
    };
  }
}

/** Builds creation options for the read-only `rslave` staging capability probe container. */
export function buildStagingProbeOptions(
  image: string,
  hostPath: string,
  containerName: string,
  jobId: string,
): ContainerCreateOptions {
  return {
    name: containerName,
    Image: image,
    Entrypoint: ['sh', '-c'],
    Cmd: [PROBE_MOUNTINFO_CMD],
    Labels: { [JOB_LABEL]: jobId },
    HostConfig: {
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      PidsLimit: PROBE_PIDS_LIMIT,
      CapDrop: ['ALL'],
      Mounts: [
        {
          Type: 'bind',
          Source: hostPath,
          Target: PROBE_TARGET,
          ReadOnly: true,
          BindOptions: { Propagation: 'rslave' },
        },
      ],
    },
  };
}

/**
 * Returns true when the longest-prefix mount entry for `targetPath` in Linux
 * `/proc/self/mountinfo` carries a `shared:` or `master:` optional tag.
 */
export function isPathOnPropagatingMount(mountInfo: string, targetPath: string): boolean {
  const normalizedTarget = normalizePath(targetPath);
  let bestMountLen = -1;
  let bestOptionalFields = '';

  for (const line of mountInfo.split('\n')) {
    const parsed = parseMountInfoLine(line);
    if (!parsed || !isPathUnder(normalizedTarget, parsed.mountPoint)) continue;
    if (parsed.mountPoint.length > bestMountLen) {
      bestMountLen = parsed.mountPoint.length;
      bestOptionalFields = parsed.optionalFields;
    }
  }

  if (bestMountLen < 0) return false;
  return /(?:^|\s)(?:shared|master):\d+(?:\s|$)/.test(bestOptionalFields);
}

/** Caches staging capability checks and prepares `<hostDir>/volumes` on capable hosts. */
export class StagingRootController {
  private capability?: Promise<StagingCapability>;
  private hostRoot?: Promise<string | undefined>;

  constructor(
    private readonly orchestration: Pick<ContainerOrchestrationInterface, 'resolveHostPath'>,
    private readonly hostDir: string,
    private readonly checkSupport: (localDir: string) => Promise<StagingCapability>,
  ) {}

  public getCapability(): Promise<StagingCapability> {
    const localRoot = path.join(this.hostDir, STAGING_VOLUMES_DIR);
    return (this.capability ??= this.checkSupport(localRoot).then((result) => {
      if (!result.supported && result.transient) this.capability = undefined;
      return result;
    }));
  }

  public async assertSupported(): Promise<void> {
    const cap = await this.getCapability();
    if (!cap.supported) throw new RcloneStagingUnsupportedError(cap.reason);
  }

  /** Ensures `<hostDir>/volumes/<opDirKey>` exists and returns its host path, or `undefined` when unsupported. */
  public async ensureOpRoot(
    opId: string,
    opTeeRuntime?: string,
  ): Promise<string | undefined> {
    const root = await this.ensureRoot(opTeeRuntime);
    if (!root) return undefined;
    const localOpDir = path.join(this.hostDir, STAGING_VOLUMES_DIR, opStagingDirKey(opId));
    await fs.mkdir(localOpDir, { recursive: true });
    return this.orchestration.resolveHostPath(localOpDir);
  }

  private ensureRoot(opTeeRuntime?: string): Promise<string | undefined> {
    if (isVmIsolatedContainerRuntime(opTeeRuntime)) return Promise.resolve(undefined);
    return (this.hostRoot ??= this.prepareRoot().then((root) => {
      if (!root && !this.capability) this.hostRoot = undefined;
      return root;
    }).catch((error) => {
      this.hostRoot = undefined;
      throw error;
    }));
  }

  private async prepareRoot(): Promise<string | undefined> {
    const cap = await this.getCapability();
    if (!cap.supported) return undefined;
    const localRoot = path.join(this.hostDir, STAGING_VOLUMES_DIR);
    await fs.mkdir(localRoot, { recursive: true });
    return this.orchestration.resolveHostPath(localRoot);
  }
}

/** Wires a `StagingRootController` backed by `checkStagingCapability` + container probe. */
export function createStagingRootController(params: {
  orchestration: ContainerOrchestrationInterface;
  pullImage: (image: string) => Promise<void>;
  jobId: string;
  hostDir: string;
  image: string;
  teeRuntime?: string;
  checkStagingSupport?: (localVolumesDir: string) => Promise<StagingCapability>;
}): StagingRootController {
  const { orchestration, pullImage, jobId, hostDir, image, teeRuntime, checkStagingSupport } =
    params;
  return new StagingRootController(
    orchestration,
    hostDir,
    checkStagingSupport ??
      ((dir) =>
        checkStagingCapability(dir, {
          teeRuntime,
          containerProbe: { orchestration, pullImage, image, jobId },
        })),
  );
}

/** Serializes async operations per logical key while allowing unrelated keys in parallel. */
export class KeyedAsyncLock {
  private readonly locks = new Map<string, Promise<void>>();

  public async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous ? previous.then(() => current) : current;
    this.locks.set(key, chained);
    if (previous) await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  public async drainAll(): Promise<void> {
    if (this.locks.size > 0) await Promise.allSettled([...this.locks.values()]);
  }
}

function parseMountInfoLine(
  line: string,
): { mountPoint: string; optionalFields: string } | undefined {
  if (!line.trim()) return undefined;
  const separatorIdx = line.indexOf(' - ');
  const prefix = separatorIdx >= 0 ? line.slice(0, separatorIdx) : line;
  const fields = prefix.split(' ');
  if (fields.length < 6 || !fields[4]) return undefined;
  return {
    mountPoint: normalizePath(unescapeMountInfoPath(fields[4])),
    optionalFields: fields.slice(6).join(' '),
  };
}

function isPathUnder(target: string, mountPoint: string): boolean {
  if (mountPoint === '/') return true;
  return target === mountPoint || target.startsWith(`${mountPoint}/`);
}

function unescapeMountInfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

function normalizePath(dir: string): string {
  const resolved = path.resolve(dir);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

async function defaultReadMountInfo(): Promise<string | undefined> {
  try {
    return await fs.readFile(MOUNTINFO_PATH, 'utf8');
  } catch {
    return undefined;
  }
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out waiting for staging probe after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timer.unref?.();
    }),
  ]);
}
