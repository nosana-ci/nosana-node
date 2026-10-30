import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { isPidAlive } from './processes.js';
import { describeError } from './util.js';

/**
 * Candidate directories for the host-global lock registry, tried in order.
 * `/run` is the canonical runtime dir (cleared on reboot, so no lock survives a
 * host restart); the tmpdir fallback keeps unprivileged nodes working. All
 * co-tenant node processes must resolve the same directory for the registry to
 * be host-global, which holds when they run with equal privilege, the normal
 * fleet setup (one launcher, N identical services).
 */
const DEFAULT_LOCK_DIRS = ['/run/nosana/vsock-cids', path.join(os.tmpdir(), 'nosana-vsock-cids')];
/** The lowest CID handed out: vsock reserves CIDs 0-2. */
const DEFAULT_BASE_CID = 3;
/** Upper bound on the CID scan so a pathological registry can't loop forever. */
const MAX_CID_SCAN = 4096;

/** Where the registry keeps its locks and which CIDs it hands out. */
export interface CidRegistryConfig {
  /** The shared lock directory (default: the first writable of {@link DEFAULT_LOCK_DIRS}). */
  dir?: string;
  /** Lowest CID handed out (default 3). */
  baseCid?: number;
}

/** How the registry probes the host; injectable for tests. */
export interface CidRegistrySystem {
  /** Is a lock's recorded owner pid alive? */
  isPidAlive: (pid: number) => boolean;
}

/**
 * Host-global vsock guest-CID allocator. A guest CID, and the host vsock port
 * derived from it, is a host-scoped resource, but N co-tenant node processes
 * each boot VMs, so reservations live as lockfiles in a directory every node
 * process resolves identically, not in per-process memory.
 *
 * A claim is a file named after the CID recording the owner pid, created
 * atomically (write-to-temp + link(2), which fails EEXIST when the CID is
 * taken). A lock whose recorded pid is dead is a crash leftover and is
 * reclaimed in place; reclaim races are settled by an atomic rename. The
 * kernel stays the ultimate arbiter regardless: QEMU refuses a duplicate
 * guest-cid, which the hypervisor treats as a retriable allocation failure.
 */
export class CidRegistry {
  private readonly baseCid: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly owned = new Set<number>();
  private dir?: Promise<string>;
  private seq = 0;

  constructor(
    private readonly config: CidRegistryConfig = {},
    system: Partial<CidRegistrySystem> = {},
  ) {
    this.baseCid = config.baseCid ?? DEFAULT_BASE_CID;
    this.isPidAlive = system.isPidAlive ?? isPidAlive;
  }

  /** Claim the lowest free CID, skipping any the caller has blacklisted. */
  async claim(skip?: (cid: number) => boolean): Promise<number> {
    const dir = await this.resolveDir();
    const endCid = this.baseCid + MAX_CID_SCAN;
    for (let cid = this.baseCid; cid < endCid; cid++) {
      if (skip?.(cid)) continue;
      if (await this.tryClaim(dir, cid)) return cid;
    }
    throw new Error(`no free vsock guest CID in [${this.baseCid}, ${endCid})`);
  }

  /**
   * Hand a claimed CID's lock to the process that holds the CID from now on
   * (the VM's QEMU, which outlives the node process that booted it), so the
   * lock is live exactly as long as the VM. The lock is rewritten in place
   * (temp file + rename), never left absent.
   */
  async transfer(cid: number, pid: number): Promise<void> {
    if (!this.owned.delete(cid)) return;
    const dir = await this.resolveDir();
    const tmp = this.tempPath(dir, 'claim');
    await fs.writeFile(tmp, JSON.stringify({ pid }));
    await fs.rename(tmp, path.join(dir, String(cid)));
  }

  /**
   * Release a CID: one this registry claimed (owner: this process), or, with
   * `owner`, one whose lock was {@link transfer}red to that pid. A no-op for
   * anything else.
   */
  async release(cid: number, owner?: number): Promise<void> {
    if (owner === undefined && !this.owned.delete(cid)) return;
    const lockPath = path.join(await this.resolveDir(), String(cid));
    // Only remove a lock that still records its owner: if another node
    // misjudged it dead and reclaimed the slot, it is no longer ours to free.
    if ((await readOwner(lockPath)) === (owner ?? process.pid)) {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }

  private resolveDir(): Promise<string> {
    const candidates = this.config.dir ? [this.config.dir] : DEFAULT_LOCK_DIRS;
    this.dir ??= firstWritableDir(candidates);
    return this.dir;
  }

  private async tryClaim(dir: string, cid: number): Promise<boolean> {
    const lockPath = path.join(dir, String(cid));
    const isClaimed =
      (await this.writeLock(dir, lockPath)) || (await this.reclaimStale(dir, cid, lockPath));
    if (isClaimed) this.owned.add(cid);
    return isClaimed;
  }

  /**
   * Take over a taken CID whose owner is dead (or whose lock is unreadable): a
   * crash leftover. The stale lock is renamed aside, which exactly one
   * contender wins, then re-verified stale (a fresh claim could have replaced
   * it since it was read) before the slot is taken.
   */
  private async reclaimStale(dir: string, cid: number, lockPath: string): Promise<boolean> {
    if (this.isLiveOwner(await readOwner(lockPath))) return false;
    const aside = this.tempPath(dir, `stale-${cid}`);
    const isRenamed = await fs.rename(lockPath, aside).then(
      () => true,
      () => false, // another contender got there first
    );
    if (!isRenamed) return false;
    if (this.isLiveOwner(await readOwner(aside))) {
      await fs.rename(aside, lockPath).catch(() => undefined);
      return false;
    }
    await fs.unlink(aside).catch(() => undefined);
    return this.writeLock(dir, lockPath);
  }

  /**
   * Create the lockfile atomically-with-content: link(2) either publishes the
   * fully written temp file under the lock name or fails EEXIST, so no reader
   * ever sees a half-written (reclaimable-looking) lock.
   */
  private async writeLock(dir: string, lockPath: string): Promise<boolean> {
    const tmp = this.tempPath(dir, 'claim');
    await fs.writeFile(tmp, JSON.stringify({ pid: process.pid }));
    try {
      await fs.link(tmp, lockPath);
      return true;
    } catch (error) {
      if (describeError(error).code === 'EEXIST') return false;
      throw error;
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  private isLiveOwner(pid: number | undefined): boolean {
    return pid !== undefined && this.isPidAlive(pid);
  }

  /** A temp file name in the lock dir, unique to this process and call. */
  private tempPath(dir: string, kind: string): string {
    return path.join(dir, `.${kind}-${process.pid}-${++this.seq}`);
  }
}

async function firstWritableDir(candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    if (await makeWritableDir(candidate)) return candidate;
  }
  throw new Error(
    `no writable directory for the vsock CID registry (tried ${candidates.join(', ')})`,
  );
}

async function makeWritableDir(dir: string): Promise<boolean> {
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.access(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The pid a lock records; undefined when it is missing or unreadable. */
async function readOwner(lockPath: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    return typeof parsed?.pid === 'number' ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}
