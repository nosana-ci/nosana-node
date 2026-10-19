import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import type { Container } from 'dockerode';
import {
  getSshKeyIdentity,
  isValidSshPublicKey,
  requireFutureSshExpiry,
  MAX_SSH_PUBLIC_KEYS,
  MAX_SSH_PUBLIC_KEYS_BYTES,
  SSH_PUBLIC_KEY_ALGORITHMS,
} from '@nosana/ssh';

import type { SshAccessPort, SshKeyGrantView } from '../types.js';
import {
  JOB_LABEL,
  SERVICE_LABEL,
  isSafeIdentifier,
} from '@nosana/container-orchestrator';

import type { ContainerRuntime } from './RuntimeTaskView.js';
import { createTar, readTarFile } from './tar.js';

/** COPY of the constants in src/NodeManager/provider/sshSidecar.ts. */
const SSH_SIDECAR_SERVICE = 'ssh-sidecar';
const SSH_SIDECAR_KEYS_DIR = '/nosana-ssh';
const SSH_SIDECAR_KEYS_FILE = 'authorized_keys';
const SSH_AUTHORIZED_KEY_OPTIONS = 'restrict,pty';

export class SshAccessError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

/** COPY of SshAccessManager's validateSshKey. */
function validateSshKey(value: unknown): string {
  if (typeof value !== 'string' || !isValidSshPublicKey(value)) {
    throw new SshAccessError('Invalid SSH public key', 400);
  }
  return value.trim();
}

/** COPY of SshAccessManager's validateSshExpiry. */
function validateSshExpiry(
  value: unknown,
  now = Date.now(),
): string | undefined {
  if (value === undefined) return undefined;
  try {
    return requireFutureSshExpiry(value, now);
  } catch (error) {
    throw new SshAccessError(
      error instanceof Error ? error.message : 'Invalid SSH expiry',
      400,
    );
  }
}

/** COPY of SshAccessManager's checkLimits. */
function checkLimits(keys: SshKeyGrantView[]): void {
  if (
    keys.length > MAX_SSH_PUBLIC_KEYS ||
    keys.reduce((n, key) => n + Buffer.byteLength(key.sshPublicKey), 0) >
      MAX_SSH_PUBLIC_KEYS_BYTES
  ) {
    throw new SshAccessError(
      `A job can contain at most ${MAX_SSH_PUBLIC_KEYS} SSH keys and ${
        MAX_SSH_PUBLIC_KEYS_BYTES / 1024
      } KiB of key data`,
      400,
    );
  }
}

/** COPY of sshSidecar.ts formatAuthorizedKeys. */
export function formatAuthorizedKeys(keys: SshKeyGrantView[]): Buffer {
  const lines = keys.map(({ sshPublicKey, expiresAt }) => {
    if (!isValidSshPublicKey(sshPublicKey))
      throw new Error('Invalid SSH public key');
    const expiry =
      expiresAt === undefined
        ? ''
        : `,expiry-time="${new Date(expiresAt)
            .toISOString()
            .slice(0, 19)
            .replace(/[-:T]/g, '')}Z"`;
    return `${SSH_AUTHORIZED_KEY_OPTIONS}${expiry} ${sshPublicKey}`;
  });
  return Buffer.from(lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
}

/**
 * The inverse of {@link formatAuthorizedKeys}: every valid key line, with the
 * expiry its `expiry-time` option names. Lines that are not a key are
 * skipped.
 */
export function parseAuthorizedKeys(content: string): SshKeyGrantView[] {
  const keys: SshKeyGrantView[] = [];
  for (const line of content.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const hasOptions = !SSH_PUBLIC_KEY_ALGORITHMS.has(tokens[0]);
    const sshPublicKey = (hasOptions ? tokens.slice(1) : tokens).join(' ');
    if (!isValidSshPublicKey(sshPublicKey)) continue;

    const expiry = hasOptions
      ? /expiry-time="(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z?"/.exec(
          tokens[0],
        )
      : null;
    const expiresAt = expiry
      ? `${expiry[1]}-${expiry[2]}-${expiry[3]}T${expiry[4]}:${expiry[5]}:${expiry[6]}.000Z`
      : undefined;
    keys.push({ sshPublicKey, ...(expiresAt ? { expiresAt } : {}) });
  }
  return keys;
}


/** What the sidecar keeps per job. */
type SshStore = {
  /** Per key identity, the grant made here, or `null` for a revoke. */
  overlay: Record<string, SshKeyGrantView | null>;
  /**
   * Per SSH sidecar container id, a sha256 of the key file as this sidecar
   * last left it. Any other content means the node has rewritten the file.
   */
  written: Record<string, string>;
};

/** A listed SSH sidecar of the job. */
type SshSidecar = { id: string; running: boolean; container: Container };

/** A sidecar's key file as read: its bytes and the keys they hold. */
type KeyFile = {
  sidecar: SshSidecar;
  content: Buffer;
  keys: SshKeyGrantView[];
};

function hash(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * The sidecar's own SSH key changes, applied to the key files the node owns.
 * They persist as an overlay (a grant or a revoke per key identity) in a JSON
 * file per job under `dataDir`, with the node's validation, identity
 * deduplication, expiry dropping and limits (a COPY of
 * src/NodeManager/provider/SshAccessManager.ts, adapted).
 *
 * On every change and on {@link reconcile}, each running SSH sidecar's
 * `/nosana-ssh/authorized_keys` is read and the overlay applied on top (the
 * node's keys survive); it is written back when that changes it, and a hash
 * of the file as left is recorded. A file whose hash no longer matches was
 * rewritten by the node, and the decisions the node made there stand: every
 * overlay entry the file contradicts (a grant whose key is absent, a revoke
 * whose key is present) is retired first, so sidecars created later do not
 * get it either.
 *
 * A sidecar the node creates later is seeded from the node database alone;
 * {@link reconcile}, run on the sidecar's discovery beat, applies the overlay
 * to it once it is running, so keys authorized mid-job reach operations that
 * have not started yet.
 *
 * The node is not aware of these changes. Any write of its own replaces the
 * key files from its database and so drops every grant made here from the
 * sidecars that exist then; those grants are retired and stay dropped.
 *
 * {@link list} answers what the key files hold with the overlay applied.
 * Before the job has any SSH sidecar that is the overlay alone: the job
 * definition's keys, which the node lists from its records, are not known to
 * the sidecar until the node writes them into a sidecar.
 */
export class RuntimeSshAccess implements SshAccessPort {
  private queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly docker: ContainerRuntime,
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** COPY of SshAccessManager.serial: one change per job at a time. */
  private async serial<T>(jobId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(jobId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(action);
    this.queues.set(jobId, current);
    try {
      return await current;
    } finally {
      if (this.queues.get(jobId) === current) this.queues.delete(jobId);
    }
  }

  private file(jobId: string): string {
    if (!isSafeIdentifier(jobId)) {
      throw new SshAccessError('Invalid job id', 400);
    }
    return path.join(this.dataDir, `ssh-${jobId}.json`);
  }

  private load(jobId: string): SshStore {
    let stored: Partial<SshStore> = {};
    try {
      stored = JSON.parse(fs.readFileSync(this.file(jobId), 'utf8'));
    } catch {
      // No file yet (or an unreadable one): an empty store.
    }
    const overlay: SshStore['overlay'] = {};
    for (const [identity, grant] of Object.entries(stored.overlay ?? {})) {
      // An expired grant changes nothing any more.
      if (grant === null || this.live([grant]).length > 0) {
        overlay[identity] = grant;
      }
    }
    return { overlay, written: { ...stored.written } };
  }

  /** Writes the store when it differs from the file. */
  private save(jobId: string, store: SshStore): void {
    const file = this.file(jobId);
    const content = JSON.stringify(store);
    try {
      if (fs.readFileSync(file, 'utf8') === content) return;
    } catch {
      // No file yet.
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  /** Deduplicated by identity, expired grants and unparsable expiries dropped. */
  private live(keys: SshKeyGrantView[]): SshKeyGrantView[] {
    const unique = new Map<string, SshKeyGrantView>();
    for (const key of keys) {
      if (typeof key?.sshPublicKey !== 'string') continue;
      // NaN fails the comparison, so an unparsable expiry is dropped too.
      if (
        key.expiresAt !== undefined &&
        !(Date.parse(key.expiresAt) > this.now())
      )
        continue;
      unique.set(getSshKeyIdentity(key.sshPublicKey), { ...key });
    }
    return [...unique.values()];
  }

  /** The job's SSH sidecars, created ones included. */
  private async sidecars(jobId: string): Promise<SshSidecar[]> {
    const infos = await this.docker.listContainersByLabels(
      [`${JOB_LABEL}=${jobId}`, `${SERVICE_LABEL}=${SSH_SIDECAR_SERVICE}`],
      { all: true },
    );
    return infos.map((info) => ({
      id: info.Id,
      running: info.State === 'running',
      container: this.docker.getContainer(info.Id),
    }));
  }

  /**
   * A sidecar's authorized_keys; empty when it has no file yet. Any other
   * failure throws: writing without having read the file would drop the
   * node's keys.
   */
  private async readFile(sidecar: Container): Promise<Buffer> {
    let archive: Buffer;
    try {
      const stream = await sidecar.getArchive({
        path: `${SSH_SIDECAR_KEYS_DIR}/${SSH_SIDECAR_KEYS_FILE}`,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      archive = Buffer.concat(chunks);
    } catch (error) {
      if ((error as { statusCode?: number } | null)?.statusCode === 404) {
        return Buffer.alloc(0);
      }
      throw error;
    }
    return readTarFile(archive, SSH_SIDECAR_KEYS_FILE) ?? Buffer.alloc(0);
  }

  /**
   * Reads the sidecars' key files and brings `store` in line with them:
   * `written` keeps the sidecars listed now alone, and a file the node has
   * rewritten since this sidecar last left it retires the overlay entries it
   * contradicts.
   */
  private async readFiles(
    store: SshStore,
    sidecars: SshSidecar[],
  ): Promise<KeyFile[]> {
    const files = await Promise.all(
      sidecars.map(async (sidecar): Promise<KeyFile> => {
        const content = await this.readFile(sidecar.container);
        const keys = parseAuthorizedKeys(content.toString('utf8'));
        return { sidecar, content, keys };
      }),
    );
    const written: SshStore['written'] = {};
    for (const { sidecar, content, keys } of files) {
      const last = store.written[sidecar.id];
      if (last === undefined) continue;
      written[sidecar.id] = last;
      if (last === hash(content)) continue;
      const present = new Set(
        keys.map((key) => getSshKeyIdentity(key.sshPublicKey)),
      );
      for (const [identity, grant] of Object.entries(store.overlay)) {
        if ((grant !== null) !== present.has(identity)) {
          delete store.overlay[identity];
        }
      }
    }
    store.written = written;
    return files;
  }

  /** A key file's keys with the overlay applied: its identities replaced. */
  private apply(
    keys: SshKeyGrantView[],
    overlay: SshStore['overlay'],
  ): SshKeyGrantView[] {
    const kept = keys.filter(
      (key) => overlay[getSshKeyIdentity(key.sshPublicKey)] === undefined,
    );
    const granted = Object.values(overlay).filter(
      (grant): grant is SshKeyGrantView => grant !== null,
    );
    return this.live([...kept, ...granted]);
  }

  /**
   * The one path a change and {@link reconcile} share. Every running SSH
   * sidecar's key file gets the overlay applied, whether this sidecar never
   * wrote it, left it as it is, or the node rewrote it since (which retires
   * what the file contradicts first). It is written back only when that
   * changes it; the hash of the file as left is recorded either way. The
   * store is saved before the writes, so a failed write is retried by the
   * next reconcile and callers can safely retry; the first failure is thrown.
   */
  private async sync(
    jobId: string,
    store: SshStore,
    change?: { identity: string; grant: SshKeyGrantView | null },
  ): Promise<void> {
    const files = await this.readFiles(store, await this.sidecars(jobId));
    if (change) store.overlay[change.identity] = change.grant;
    const keys = files.map((file) => this.apply(file.keys, store.overlay));
    if (change) {
      // The limits hold for what any sidecar ends up with, later ones too.
      checkLimits(
        this.live([...keys.flat(), ...this.apply([], store.overlay)]),
      );
    }
    this.save(jobId, store);
    const results = await Promise.allSettled(
      files.map(async ({ sidecar, content }, i) => {
        // The node seeds a created sidecar before it starts, which replaces
        // the file: it gets the overlay once it runs.
        if (!sidecar.running) return;
        const next = formatAuthorizedKeys(keys[i]);
        if (!next.equals(content)) {
          await sidecar.container.putArchive(
            Readable.from(
              createTar([
                { name: SSH_SIDECAR_KEYS_FILE, content: next, mode: 0o600 },
              ]),
            ),
            { path: SSH_SIDECAR_KEYS_DIR },
          );
        }
        store.written[sidecar.id] = hash(next);
      }),
    );
    this.save(jobId, store);
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) throw failed.reason;
  }

  async list(jobId: string): Promise<SshKeyGrantView[]> {
    const store = this.load(jobId);
    const files = await this.readFiles(store, await this.sidecars(jobId));
    if (files.length === 0) return this.apply([], store.overlay);
    return this.live(
      files.flatMap((file) => this.apply(file.keys, store.overlay)),
    );
  }

  /**
   * Applies the overlay to every running SSH sidecar of the job that does
   * not hold it yet: one the node created after a change, or one a write
   * failed for. Without an overlay it does not touch the runtime.
   */
  reconcile(jobId: string): Promise<void> {
    return this.serial(jobId, async () => {
      const store = this.load(jobId);
      if (Object.keys(store.overlay).length > 0) await this.sync(jobId, store);
    });
  }

  private update(
    jobId: string,
    change: () => { identity: string; grant: SshKeyGrantView | null },
  ): Promise<void> {
    return this.serial(jobId, () =>
      this.sync(jobId, this.load(jobId), change()),
    );
  }

  async authorize(
    jobId: string,
    sshPublicKey: string,
    expiresAt?: string,
  ): Promise<void> {
    sshPublicKey = validateSshKey(sshPublicKey);
    expiresAt = validateSshExpiry(expiresAt, this.now());
    const identity = getSshKeyIdentity(sshPublicKey);
    await this.update(jobId, () => {
      // An expiry must still be valid after waiting for another update.
      validateSshExpiry(expiresAt, this.now());
      return {
        identity,
        grant: {
          sshPublicKey,
          ...(expiresAt === undefined ? {} : { expiresAt }),
        },
      };
    });
  }

  async revoke(jobId: string, sshPublicKey: string): Promise<void> {
    const identity = getSshKeyIdentity(validateSshKey(sshPublicKey));
    await this.update(jobId, () => ({ identity, grant: null }));
  }
}
