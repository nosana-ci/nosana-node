import fs from 'fs/promises';
import os from 'os';
import path from 'path';

/**
 * Candidate directories for the host-global lock registry, tried in order.
 * `/run` is the canonical runtime dir (cleared on reboot, so no lock survives a
 * host restart); the tmpdir fallback keeps unprivileged nodes working. All
 * co-tenant node processes must resolve the same directory for the registry to
 * be host-global — which holds when they run with equal privilege, the normal
 * fleet setup (one launcher, N identical services).
 */
const DEFAULT_LOCK_DIRS = [
  '/run/nosana/vsock-cids',
  path.join(os.tmpdir(), 'nosana-vsock-cids'),
];

/** Upper bound on the CID scan so a pathological registry can't loop forever. */
const MAX_CID_SCAN = 4096;

/** Is a process with this PID alive? EPERM means "alive, just not ours". */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface CidRegistryOptions {
  /** Override the shared lock directory (tests, non-standard hosts). */
  dir?: string;
  /** Lowest CID handed out; CIDs 0–2 are reserved by vsock (default 3). */
  baseCid?: number;
  /** Liveness probe for recorded owner PIDs (injectable for tests). */
  isPidAlive?: (pid: number) => boolean;
}

/**
 * Host-global vsock guest-CID allocator. A guest CID — and the host vsock
 * port derived from it — is a *host*-scoped resource, but N co-tenant node
 * processes each boot VMs, so reservations live as lockfiles in a directory
 * every node process resolves identically, not in per-process memory.
 *
 * A claim is a file named after the CID recording the owner PID, created
 * atomically (write-to-temp + link(2), which fails EEXIST when the CID is
 * taken). A lock whose recorded PID is dead is a crash leftover and is
 * reclaimed in place; reclaim races are settled by an atomic rename. The
 * kernel stays the ultimate arbiter regardless: QEMU refuses a duplicate
 * guest-cid, which the hypervisor treats as a retriable allocation failure.
 */
export class CidRegistry {
  private readonly explicitDir?: string;
  private readonly baseCid: number;
  private readonly alive: (pid: number) => boolean;
  private readonly owned = new Set<number>();
  private dirPromise?: Promise<string>;
  private seq = 0;

  constructor(opts: CidRegistryOptions = {}) {
    this.explicitDir = opts.dir;
    this.baseCid = opts.baseCid ?? 3;
    this.alive = opts.isPidAlive ?? isPidAlive;
  }

  /** Claim the lowest free CID, skipping any the caller has blacklisted. */
  async claim(skip?: (cid: number) => boolean): Promise<number> {
    const dir = await this.resolveDir();
    for (let cid = this.baseCid; cid < this.baseCid + MAX_CID_SCAN; cid++) {
      if (skip?.(cid)) continue;
      if (await this.tryClaim(dir, cid)) return cid;
    }
    throw new Error(
      `no free vsock guest CID in [${this.baseCid}, ${this.baseCid + MAX_CID_SCAN})`,
    );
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
    const tmp = path.join(dir, `.claim-${process.pid}-${++this.seq}`);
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
    const dir = await this.resolveDir();
    const lockPath = path.join(dir, String(cid));
    // Only remove a lock that still records its owner: if another node
    // misjudged it dead and reclaimed the slot, it is no longer ours to free.
    if ((await this.readOwner(lockPath)) === (owner ?? process.pid)) {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }

  private resolveDir(): Promise<string> {
    return (this.dirPromise ??= (async () => {
      const candidates = this.explicitDir ? [this.explicitDir] : DEFAULT_LOCK_DIRS;
      for (const candidate of candidates) {
        try {
          await fs.mkdir(candidate, { recursive: true });
          await fs.access(candidate, fs.constants.W_OK);
          return candidate;
        } catch {
          continue;
        }
      }
      throw new Error(
        `no writable directory for the vsock CID registry (tried ${candidates.join(', ')})`,
      );
    })());
  }

  private async tryClaim(dir: string, cid: number): Promise<boolean> {
    const lockPath = path.join(dir, String(cid));
    if (await this.writeLock(dir, lockPath)) {
      this.owned.add(cid);
      return true;
    }

    // Taken. Honour a live owner; a dead PID (or an unreadable file) is a
    // crash leftover to reclaim.
    const owner = await this.readOwner(lockPath);
    if (owner !== undefined && this.alive(owner)) return false;

    // Reclaim: atomically rename the stale lock aside — exactly one contender
    // wins the rename — then re-verify it really is stale (a fresh claim could
    // have replaced it since we read it) before taking the slot ourselves.
    const aside = path.join(dir, `.stale-${cid}-${process.pid}-${++this.seq}`);
    try {
      await fs.rename(lockPath, aside);
    } catch {
      return false; // another contender got there first
    }
    const asideOwner = await this.readOwner(aside);
    if (asideOwner !== undefined && this.alive(asideOwner)) {
      await fs.rename(aside, lockPath).catch(() => undefined);
      return false;
    }
    await fs.unlink(aside).catch(() => undefined);
    if (await this.writeLock(dir, lockPath)) {
      this.owned.add(cid);
      return true;
    }
    return false;
  }

  /**
   * Create the lockfile atomically-with-content: link(2) either publishes the
   * fully written temp file under the lock name or fails EEXIST, so no reader
   * ever sees a half-written (reclaimable-looking) lock.
   */
  private async writeLock(dir: string, lockPath: string): Promise<boolean> {
    const tmp = path.join(dir, `.claim-${process.pid}-${++this.seq}`);
    await fs.writeFile(tmp, JSON.stringify({ pid: process.pid }));
    try {
      await fs.link(tmp, lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  private async readOwner(lockPath: string): Promise<number | undefined> {
    try {
      const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      return typeof parsed?.pid === 'number' ? parsed.pid : undefined;
    } catch {
      return undefined;
    }
  }
}
