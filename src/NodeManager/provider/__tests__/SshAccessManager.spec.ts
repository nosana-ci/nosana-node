import { Readable } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { SshAccessManager } from '../SshAccessManager.js';
import { NodeRepository } from '../../repository/NodeRepository.js';

const a =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 a';
const b =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq6 b';
const c =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq7 c';
const now = Date.parse('2026-08-30T12:00:00Z');

function fixture() {
  const db: any = {
    data: {
      flows: {
        job: {
          id: 'job',
          state: { status: 'running' },
          jobDefinition: { ssh: { public_keys: [a] } },
        },
      },
    },
    write: vi.fn(),
  };
  const repository = new NodeRepository(db);
  const files: string[] = [];
  const container: any = {
    putArchive: vi.fn(async (stream) => {
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const tar = Buffer.concat(chunks);
      files.push(
        tar.toString(
          'utf8',
          512,
          512 + parseInt(tar.toString('ascii', 124, 135).trim(), 8),
        ),
      );
    }),
    exec: vi.fn(async () => ({
      start: async () => Readable.from([]),
      inspect: async () => ({ ExitCode: 0 }),
    })),
  };
  const manager = (sidecars: any[] = [container]) =>
    new SshAccessManager(
      repository,
      async () => sidecars,
      () => now,
    );
  return { db, repository, container, files, manager };
}

describe('persistent SSH key lifecycle', () => {
  it('preserves deployment keys when adding permanent and temporary keys', async () => {
    const f = fixture();
    const m = f.manager();
    await m.authorize('job', b);
    const expiresAt = new Date(now + 3600000).toISOString();
    await m.authorize('job', c, expiresAt);
    expect(await m.list('job')).toEqual([
      { sshPublicKey: a },
      { sshPublicKey: b },
      { sshPublicKey: c, expiresAt },
    ]);
    expect(f.files.at(-1)).toContain('expiry-time="20260830130000Z"');
    expect(await f.manager().list('job')).toHaveLength(3);
  });
  it('deduplicates and revokes by key material regardless of comment', async () => {
    const f = fixture();
    const m = f.manager();
    await m.authorize('job', a.replace(' a', ' changed'));
    expect(await m.list('job')).toHaveLength(1);
    await m.revoke('job', a);
    expect(await m.list('job')).toEqual([]);
    expect(f.files.at(-1)).toBe('');
    await f.manager().prepare('job', f.container);
    expect(f.files.at(-1)).toBe('');
  });
  it('replaces permanent keys and preserves temporary CLI access', async () => {
    const f = fixture();
    const m = f.manager();
    const expiresAt = new Date(now + 60000).toISOString();
    await m.authorize('job', c, expiresAt);
    expect(await m.replace('job', [b])).toEqual([
      { sshPublicKey: b },
      { sshPublicKey: c, expiresAt },
    ]);
    expect(await m.replace('job', [])).toEqual([
      { sshPublicKey: c, expiresAt },
    ]);
    await m.revoke('job', c);
    expect(await f.manager().list('job')).toEqual([]);
  });
  it('serializes concurrent updates without losing keys', async () => {
    const f = fixture();
    const m = f.manager();
    await Promise.all([m.authorize('job', b), m.authorize('job', c)]);
    expect(await m.list('job')).toHaveLength(3);
  });
  it('keeps a revocation persisted if a sidecar write fails', async () => {
    const f = fixture();
    const m = f.manager();
    f.container.putArchive.mockRejectedValueOnce(new Error('offline'));
    await expect(m.revoke('job', a)).rejects.toThrow('offline');
    expect(f.repository.getSshKeyGrants('job')).toEqual([]);
    await f.manager().prepare('job', f.container);
    expect(f.files.at(-1)).toBe('');
  });
  it('writes every running sidecar and seeds a later one from the saved set', async () => {
    const f = fixture();
    const writes: string[] = [];
    const sidecar = () => ({
      putArchive: vi.fn(async (stream: any) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const tar = Buffer.concat(chunks);
        writes.push(
          tar.toString(
            'utf8',
            512,
            512 + parseInt(tar.toString('ascii', 124, 135).trim(), 8),
          ),
        );
      }),
      exec: f.container.exec,
    });
    const first = sidecar();
    const second = sidecar();
    await f.manager([first, second]).authorize('job', b);
    expect(first.putArchive).toHaveBeenCalledTimes(1);
    expect(second.putArchive).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toBe(writes[1]);
    expect(writes[0]).toContain(b);

    // An operation that starts later gets the same effective set.
    const later = sidecar();
    await f.manager([]).prepare('job', later as any);
    expect(writes[2]).toBe(writes[0]);
  });
  it('saves keys even when no sidecar is running yet', async () => {
    const f = fixture();
    await f.manager([]).authorize('job', b);
    expect(f.repository.getSshKeyGrants('job')).toEqual([
      { sshPublicKey: a },
      { sshPublicKey: b },
    ]);
    expect(f.files).toHaveLength(0);
  });
  it('does not seed expired keys and refuses ended jobs', async () => {
    const f = fixture();
    f.repository.setSshKeyGrants('job', [
      { sshPublicKey: b, expiresAt: new Date(now - 1).toISOString() },
    ]);
    await f.manager().prepare('job', f.container);
    expect(f.files.at(-1)).toBe('');
    f.db.data.flows.job.state.endTime = now;
    await expect(f.manager().authorize('job', a)).rejects.toThrow('active job');
  });
  it('persists cleanup and removes state when a flow is deleted', async () => {
    const f = fixture();
    await f.manager().cleanup('job');
    expect(f.repository.getSshKeyGrants('job')).toEqual([]);
    f.repository.deleteflow('job');
    expect(f.repository.getSshKeyGrants('job')).toBeUndefined();
  });
  it('rejects key injection and too many distinct keys before saving', async () => {
    const f = fixture();
    await expect(f.manager().authorize('job', `${a}\n${b}`)).rejects.toThrow(
      'Invalid SSH',
    );
    const keys = Array.from({ length: 11 }, (_, i) =>
      a.replace('VTq5', `VTq${String.fromCharCode(65 + i)}`),
    );
    await expect(f.manager().replace('job', keys)).rejects.toThrow(
      'at most 10',
    );
    expect(f.repository.getSshKeyGrants('job')).toBeUndefined();
  });
  it('updates the expiry of a previously permanent key without leaving a permanent duplicate', async () => {
    const f = fixture();
    const expiresAt = new Date(now + 60000).toISOString();
    await f.manager().authorize('job', a, expiresAt);
    expect(await f.manager().list('job')).toEqual([
      { sshPublicKey: a, expiresAt },
    ]);
    expect(f.files.at(-1)?.split('\n').filter(Boolean)).toHaveLength(1);
  });
});
