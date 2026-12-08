import { Readable } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { SshAccessManager } from '../SshAccessManager.js';
import { FlowStore } from '../../store/FlowStore.js';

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
  const repository = new FlowStore(db);
  const files: string[] = [];
  const hostKeys: string[] = [];
  const sidecar = (): any => ({
    putArchive: vi.fn(async (stream) => {
      const entries = await readTar(stream);
      if (entries.host_key !== undefined) hostKeys.push(entries.host_key);
      // Live updates land under a staged name, seeds under the final one.
      const keys = Object.entries(entries).find(([name]) => name !== 'host_key');
      if (keys) files.push(keys[1]);
    }),
    exec: vi.fn(async () => ({
      start: async () => Readable.from([]),
      inspect: async () => ({ ExitCode: 0 }),
    })),
  });
  const container = sidecar();
  const manager = (sidecars: any[] = [container]) =>
    new SshAccessManager(
      repository,
      async () => sidecars,
      () => now,
    );
  return { db, repository, container, sidecar, files, hostKeys, manager };
}

async function readTar(stream: AsyncIterable<Buffer>): Promise<Record<string, string>> {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const tar = Buffer.concat(chunks);
  const entries: Record<string, string> = {};
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const raw = tar.toString('utf8', offset, offset + 100);
    const name = raw.slice(0, raw.indexOf('\0') === -1 ? undefined : raw.indexOf('\0'));
    if (!name) break;
    const size = parseInt(tar.toString('ascii', offset + 124, offset + 135).trim(), 8);
    entries[name] = tar.toString('utf8', offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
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
    const first = f.sidecar();
    const second = f.sidecar();
    await f.manager([first, second]).authorize('job', b);
    expect(first.putArchive).toHaveBeenCalledTimes(1);
    expect(second.putArchive).toHaveBeenCalledTimes(1);
    expect(f.files).toHaveLength(2);
    expect(f.files[0]).toBe(f.files[1]);
    expect(f.files[0]).toContain(b);
    expect(f.hostKeys).toHaveLength(0);

    // An operation that starts later gets the same effective set.
    const later = f.sidecar();
    await f.manager([]).prepare('job', later);
    expect(f.files[2]).toBe(f.files[0]);
    expect(later.exec).not.toHaveBeenCalled();
  });
  it('keeps one host key per job across sidecars and forgets it with the flow', async () => {
    const f = fixture();
    await f.manager().prepare('job', f.container);
    await f.manager().prepare('job', f.sidecar());
    expect(f.hostKeys).toHaveLength(2);
    expect(f.hostKeys[0]).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(f.hostKeys[1]).toBe(f.hostKeys[0]);
    expect(f.repository.getSshHostKey('job')).toBe(f.hostKeys[0]);
    f.repository.deleteflow('job');
    expect(f.repository.getSshHostKey('job')).toBeUndefined();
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
    f.db.data.flows.job.state.status = 'success';
    await expect(f.manager().authorize('job', a)).rejects.toThrow('active job');
  });
  it('serves a flow the node resumed, which still carries an endTime', async () => {
    const f = fixture();
    f.db.data.flows.job.state.endTime = now - 1;
    await f.manager().prepare('job', f.container);
    expect(f.files.at(-1)).toContain(a);
    await f.manager().authorize('job', b);
    expect(await f.manager().list('job')).toHaveLength(2);
  });
  it('writes a sidecar that was seeded while an update was queued behind it', async () => {
    const f = fixture();
    const later = f.sidecar();
    const sidecars = [f.container];
    const m = f.manager(sidecars);
    const seeding = m.prepare('job', later); // queued first, from the old set
    sidecars.push(later); // the created sidecar is visible to lookups now
    await Promise.all([seeding, m.authorize('job', b)]);
    expect(later.putArchive).toHaveBeenCalledTimes(2);
    expect(f.files.at(-1)).toContain(b);
  });
  it('removes state when a flow is deleted', async () => {
    const f = fixture();
    await f.manager().authorize('job', b);
    expect(f.repository.getSshKeyGrants('job')).toHaveLength(2);
    f.repository.deleteflow('job');
    expect(f.repository.getSshKeyGrants('job')).toBeUndefined();
  });
  it('rejects key injection before saving', async () => {
    const f = fixture();
    await expect(f.manager().authorize('job', `${a}\n${b}`)).rejects.toThrow(
      'Invalid SSH',
    );
    expect(f.repository.getSshKeyGrants('job')).toBeUndefined();
  });

  it('refuses an authorization that would exceed the key limit', async () => {
    const f = fixture();
    const m = f.manager();
    // The definition already grants `a`; fill the set to the limit of 10, then
    // one more distinct key is refused and the saved set is left unchanged.
    const extra = Array.from({ length: 9 }, (_, i) =>
      a.replace('VTq5', `VTq${String.fromCharCode(65 + i)}`),
    );
    for (const key of extra) await m.authorize('job', key);
    expect(f.repository.getSshKeyGrants('job')).toHaveLength(10);

    await expect(m.authorize('job', a.replace('VTq5', 'VTqZ'))).rejects.toThrow(
      'at most 10',
    );
    expect(f.repository.getSshKeyGrants('job')).toHaveLength(10);
  });
  it('carries keys granted mid-job into a revision and follows its definition keys', async () => {
    const f = fixture();
    const m = f.manager();
    await m.authorize('job', c);
    expect(
      m.keysForRevision('job', { ssh: { public_keys: [b] } } as any),
    ).toEqual([{ sshPublicKey: c }, { sshPublicKey: b }]);
  });
  it('refuses a revision whose keys and the keys granted mid-job exceed the limit', async () => {
    const f = fixture();
    const m = f.manager();
    const granted = Array.from({ length: 9 }, (_, i) =>
      a.replace('VTq5', `VTq${String.fromCharCode(65 + i)}`),
    );
    for (const key of granted) await m.authorize('job', key);

    expect(() =>
      m.checkRevisionKeys('job', { ssh: { public_keys: [a] } } as any),
    ).not.toThrow();
    expect(() =>
      m.checkRevisionKeys('job', { ssh: { public_keys: [a, b] } } as any),
    ).toThrow('at most 10');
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
