import fs from 'node:fs/promises';
import path from 'node:path';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import {
  RcloneStagingUnsupportedError,
  STAGING_VOLUMES_DIR,
} from './rcloneConfig.js';

const MOUNTINFO_PATH = '/proc/self/mountinfo';
const DOCKERENV_PATH = '/.dockerenv';

export type StagingCapability =
  | { supported: true }
  | { supported: false; reason: string };

export type StagingCapabilityDeps = {
  teeRuntime?: string;
  platform?: NodeJS.Platform;
  isContainerized?: () => Promise<boolean>;
  readMountInfo?: () => Promise<string | undefined>;
};

/**
 * Checks whether this runtime can propagate live FUSE mounts into running
 * containers via `ro,rslave` staging.
 *
 * - TEE / confidential-VM runtimes (`SEV-SNP`, `SEV-GUEST`, etc.) cannot receive
 *   host Linux mount propagation across the VM boundary.
 * - On native Linux hosts (outside `/.dockerenv`), inspects `/proc/self/mountinfo`
 *   to verify the longest-prefix mount for `localVolumesDir` is `shared` or
 *   `slave` (`master:`), which Docker/Podman require for `rslave` bind mounts.
 * - Inside a containerized `job-runtime` sidecar (`/.dockerenv` present),
 *   `/proc/self/mountinfo` reflects the sidecar's own bind mount rather than the
 *   host's; non-TEE runtimes rely on the node's shared host mount setup.
 */
export async function checkStagingCapability(
  localVolumesDir: string,
  deps: StagingCapabilityDeps = {},
): Promise<StagingCapability> {
  if (deps.teeRuntime) {
    return {
      supported: false,
      reason: `Dynamic volumes are not supported on TEE runtime "${deps.teeRuntime}"`,
    };
  }
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    return { supported: true };
  }
  const containerized = await (deps.isContainerized ?? defaultIsContainerized)();
  if (containerized) {
    return { supported: true };
  }

  const mountInfo = await (deps.readMountInfo ?? defaultReadMountInfo)();
  if (!mountInfo) {
    return { supported: true };
  }
  if (!isPathOnPropagatingMount(mountInfo, localVolumesDir)) {
    return {
      supported: false,
      reason: `Host mount for "${localVolumesDir}" is not a shared or slave mount`,
    };
  }
  return { supported: true };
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
    if (!parsed) continue;
    if (!isPathUnder(normalizedTarget, parsed.mountPoint)) continue;
    if (parsed.mountPoint.length > bestMountLen) {
      bestMountLen = parsed.mountPoint.length;
      bestOptionalFields = parsed.optionalFields;
    }
  }

  if (bestMountLen < 0) return false;
  return /(?:^|\s)(?:shared|master):\d+(?:\s|$)/.test(bestOptionalFields);
}

function parseMountInfoLine(
  line: string,
): { mountPoint: string; optionalFields: string } | undefined {
  if (!line.trim()) return undefined;
  const separatorIdx = line.indexOf(' - ');
  const prefix = separatorIdx >= 0 ? line.slice(0, separatorIdx) : line;
  const fields = prefix.split(' ');
  if (fields.length < 6 || !fields[4]) return undefined;
  const mountPoint = normalizePath(unescapeMountInfoPath(fields[4]));
  const optionalFields = fields.slice(6).join(' ');
  return { mountPoint, optionalFields };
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

async function defaultIsContainerized(): Promise<boolean> {
  try {
    await fs.access(DOCKERENV_PATH);
    return true;
  } catch {
    return false;
  }
}

async function defaultReadMountInfo(): Promise<string | undefined> {
  try {
    return await fs.readFile(MOUNTINFO_PATH, 'utf8');
  } catch {
    return undefined;
  }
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
    return (this.capability ??= this.checkSupport(localRoot));
  }

  public async assertSupported(): Promise<void> {
    const cap = await this.getCapability();
    if (!cap.supported) throw new RcloneStagingUnsupportedError(cap.reason);
  }

  public ensureRoot(): Promise<string | undefined> {
    return (this.hostRoot ??= this.prepareRoot().catch((error) => {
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
