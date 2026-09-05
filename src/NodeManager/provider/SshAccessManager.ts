import type { Container } from 'dockerode';
import type { Flow } from '@nosana/sdk';
import type { NodeRepository } from '../repository/NodeRepository.js';
import type { SshKeyGrant } from '../db/index.js';
import {
  MAX_SSH_PUBLIC_KEYS,
  MAX_SSH_PUBLIC_KEYS_BYTES,
  extractSshPublicKeys,
  getSshKeyIdentity,
  isSshPublicKey,
  replaceSshAuthorizedKeys,
  removeSshAuthorizedKeys,
} from './sshGateway.js';

export class SshAccessError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

export function isActiveSshFlow(flow: Flow | undefined): boolean {
  return (
    !!flow &&
    !flow.state?.endTime &&
    !['success', 'failed', 'stopped'].includes(flow.state?.status)
  );
}

export function validateSshKey(value: unknown): string {
  if (typeof value !== 'string' || !isSshPublicKey(value)) {
    throw new SshAccessError('Invalid SSH public key', 400);
  }
  return value.trim();
}

export function validateSshExpiry(
  value: unknown,
  now = Date.now(),
): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  ) {
    throw new SshAccessError(
      'expiresAt must be an ISO 8601 UTC timestamp',
      400,
    );
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= now) {
    throw new SshAccessError('SSH expiry must be in the future', 400);
  }
  // Reject dates that JavaScript normalizes (for example February 30).
  if (date.toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new SshAccessError('Invalid SSH expiry', 400);
  }
  return date.toISOString();
}

function checkLimits(keys: SshKeyGrant[]): void {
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

/** Persists the effective key set, including an empty set after revocation. */
export class SshAccessManager {
  private queues = new Map<string, Promise<unknown>>();
  constructor(
    private repository: NodeRepository,
    private gateway: () => Promise<Container>,
    private now: () => number = Date.now,
  ) {}

  private async serial<T>(jobId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(jobId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(action);
    this.queues.set(jobId, current);
    try {
      return await current;
    } finally {
      if (this.queues.get(jobId) === current) this.queues.delete(jobId);
    }
  }

  private read(jobId: string): SshKeyGrant[] {
    const flow = this.repository.getFlow(jobId);
    if (!flow || !isActiveSshFlow(flow))
      throw new SshAccessError('Could not find active job', 404);
    const stored = this.repository.getSshKeyGrants(jobId);
    const keys: SshKeyGrant[] =
      stored ??
      extractSshPublicKeys(flow.jobDefinition).map((sshPublicKey) => ({
        sshPublicKey,
      }));
    const unique = new Map<string, SshKeyGrant>();
    for (const key of keys) {
      // Drops expired grants and unparsable expiries (NaN fails the comparison).
      if (key.expiresAt !== undefined && !(Date.parse(key.expiresAt) > this.now()))
        continue;
      unique.set(getSshKeyIdentity(key.sshPublicKey), { ...key });
    }
    return [...unique.values()];
  }

  async list(jobId: string): Promise<SshKeyGrant[]> {
    return this.read(jobId);
  }

  private apply(
    container: Container,
    jobId: string,
    change: (keys: SshKeyGrant[]) => SshKeyGrant[],
  ): Promise<SshKeyGrant[]> {
    return this.serial(jobId, async () => {
      const keys = change(this.read(jobId));
      checkLimits(keys);
      // Save desired state first. A failed gateway write must not resurrect revoked
      // keys on restart; callers receive an error and can safely retry the update.
      this.repository.setSshKeyGrants(jobId, keys);
      await replaceSshAuthorizedKeys(container, jobId, keys);
      return keys;
    });
  }

  private async update(
    jobId: string,
    change: (keys: SshKeyGrant[]) => SshKeyGrant[],
  ): Promise<SshKeyGrant[]> {
    // Gateway restoration acquires the same per-job locks; do it before locking.
    return this.apply(await this.gateway(), jobId, change);
  }

  async authorize(
    jobId: string,
    sshPublicKey: string,
    expiresAt?: string,
  ): Promise<void> {
    sshPublicKey = validateSshKey(sshPublicKey);
    expiresAt = validateSshExpiry(expiresAt, this.now());
    await this.update(jobId, (keys) => {
      // An expiry must still be valid after waiting for another update.
      validateSshExpiry(expiresAt, this.now());
      return [
        ...keys.filter(
          (key) =>
            getSshKeyIdentity(key.sshPublicKey) !==
            getSshKeyIdentity(sshPublicKey),
        ),
        { sshPublicKey, ...(expiresAt === undefined ? {} : { expiresAt }) },
      ];
    });
  }

  async revoke(jobId: string, sshPublicKey: string): Promise<void> {
    const identity = getSshKeyIdentity(validateSshKey(sshPublicKey));
    await this.update(jobId, (keys) =>
      keys.filter((key) => getSshKeyIdentity(key.sshPublicKey) !== identity),
    );
  }

  async replace(jobId: string, publicKeys: unknown): Promise<SshKeyGrant[]> {
    if (!Array.isArray(publicKeys))
      throw new SshAccessError('Expected publicKeys array', 400);
    const permanent = new Map<string, SshKeyGrant>();
    for (const value of publicKeys) {
      const sshPublicKey = validateSshKey(value);
      permanent.set(getSshKeyIdentity(sshPublicKey), { sshPublicKey });
    }
    checkLimits([...permanent.values()]);
    return this.update(jobId, (keys) => [
      ...permanent.values(),
      ...keys.filter(
        (key) =>
          key.expiresAt !== undefined &&
          !permanent.has(getSshKeyIdentity(key.sshPublicKey)),
      ),
    ]);
  }

  async prepare(jobId: string): Promise<void> {
    await this.update(jobId, (keys) => keys);
  }

  async restore(container: Container): Promise<void> {
    for (const flow of Object.values(this.repository.getFlows())) {
      if (isActiveSshFlow(flow)) await this.apply(container, flow.id, (keys) => keys);
      else await this.cleanup(flow.id, container);
    }
  }

  async cleanup(jobId: string, container?: Container): Promise<void> {
    await this.serial(jobId, async () => {
      // Retain the empty override until the flow is deleted.
      this.repository.setSshKeyGrants(jobId, []);
      if (container) await removeSshAuthorizedKeys(container, jobId);
    });
  }
}
