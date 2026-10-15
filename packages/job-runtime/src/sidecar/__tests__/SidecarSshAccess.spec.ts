import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SidecarSshAccess,
  formatAuthorizedKeys,
  parseAuthorizedKeys,
} from '../SidecarSshAccess.js';
import { createTar, readTarFile } from '../tar.js';
import { JOB, fakeContainer, fakeDocker } from './fakeDocker.js';

const KEY_A =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 a';
const KEY_B =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq6 b';
const KEY_C =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq7 c';

const NOW = Date.parse('2026-01-01T00:00:00Z');
const LATER = '2026-01-02T00:00:00.000Z';

function sidecarListing(id: string, state = 'running') {
  return {
    Id: id,
    State: state,
    Created: 1,
    Labels: {
      'com.nosana.job': JOB,
      'com.nosana.opIndex': '0',
      'com.nosana.service': 'ssh-sidecar',
    },
  };
}

/** A sidecar whose authorized_keys round-trips through put/getArchive. */
function keyedSidecar(id: string, initial?: string) {
  const container = fakeContainer(id);
  let file = initial;
  container.getArchive.mockImplementation(async () => {
    if (file === undefined) {
      throw Object.assign(new Error('no such file'), { statusCode: 404 });
    }
    return Readable.from([
      createTar([
        { name: 'authorized_keys', content: Buffer.from(file), mode: 0o600 },
      ]),
    ]);
  });
  container.putArchive.mockImplementation(
    async (archive: Readable, options: { path: string }) => {
      expect(options).toEqual({ path: '/nosana-ssh' });
      const chunks: Buffer[] = [];
      for await (const chunk of archive) chunks.push(chunk);
      file = readTarFile(Buffer.concat(chunks), 'authorized_keys')!.toString();
    },
  );
  return {
    container,
    file: () => file,
    /** What the node does: replace the file. */
    nodeWrites: (content: string) => {
      file = content;
    },
  };
}

describe('tar', () => {
  it('reads back the file it wrote', () => {
    const archive = createTar([
      { name: 'host_key', content: Buffer.from('secret'), mode: 0o600 },
      { name: 'authorized_keys', content: Buffer.alloc(700, 'k'), mode: 0o600 },
    ]);
    expect(readTarFile(archive, 'host_key')?.toString()).toBe('secret');
    expect(readTarFile(archive, 'authorized_keys')?.length).toBe(700);
    expect(readTarFile(archive, 'missing')).toBeUndefined();
  });
});

describe('authorized_keys', () => {
  it('parses what formatAuthorizedKeys writes, expiry included', () => {
    const content = formatAuthorizedKeys([
      { sshPublicKey: KEY_A },
      { sshPublicKey: KEY_B, expiresAt: LATER },
    ]).toString();

    expect(content).toBe(
      `restrict,pty ${KEY_A}\nrestrict,pty,expiry-time="20260102000000Z" ${KEY_B}\n`,
    );
    expect(parseAuthorizedKeys(`${content}\n# comment\ngarbage\n`)).toEqual([
      { sshPublicKey: KEY_A },
      { sshPublicKey: KEY_B, expiresAt: LATER },
    ]);
  });
});

describe('SidecarSshAccess', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-runtime-ssh-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(...sidecars: Array<ReturnType<typeof keyedSidecar>>) {
    const { docker, client, state } = fakeDocker(
      sidecars.map((s) => s.container),
    );
    state.listing = sidecars.map((s) => sidecarListing(s.container.id));
    return {
      docker,
      client,
      state,
      access: new SidecarSshAccess(client, dir, () => NOW),
    };
  }

  /** The job's store as saved. */
  function stored() {
    return JSON.parse(fs.readFileSync(path.join(dir, `ssh-${JOB}.json`), 'utf8'));
  }

  it('finds the sidecars by job and service labels', async () => {
    const sidecar = keyedSidecar('s1', '');
    const { docker, access } = setup(sidecar);

    await access.list(JOB);

    expect(docker.listContainers).toHaveBeenCalledWith({
      all: true,
      filters: {
        label: [`com.nosana.job=${JOB}`, 'com.nosana.service=ssh-sidecar'],
      },
    });
  });

  it('writes a sidecar it never wrote: the overlay on top of its keys', async () => {
    const seeded = `restrict,pty ${KEY_A}\n`;
    const one = keyedSidecar('s1', seeded);
    const two = keyedSidecar('s2');
    const { access } = setup(one, two);

    await access.authorize(JOB, KEY_B, LATER);

    expect(parseAuthorizedKeys(one.file()!)).toEqual([
      { sshPublicKey: KEY_A },
      { sshPublicKey: KEY_B, expiresAt: LATER },
    ]);
    // A sidecar with no file yet gets the grants alone.
    expect(parseAuthorizedKeys(two.file()!)).toEqual([
      { sshPublicKey: KEY_B, expiresAt: LATER },
    ]);
    expect(await access.list(JOB)).toEqual([
      { sshPublicKey: KEY_A },
      { sshPublicKey: KEY_B, expiresAt: LATER },
    ]);
  });

  it('persists the overlay and the hash of each file it left', async () => {
    const sidecar = keyedSidecar('s1', `restrict,pty ${KEY_A}\n`);
    const { client, access } = setup(sidecar);

    await access.authorize(JOB, KEY_B);
    await access.revoke(JOB, KEY_A);

    expect(stored()).toEqual({
      overlay: {
        [identity(KEY_B)]: { sshPublicKey: KEY_B },
        [identity(KEY_A)]: null,
      },
      written: { s1: sha256(formatAuthorizedKeys([{ sshPublicKey: KEY_B }])) },
    });
    expect(parseAuthorizedKeys(sidecar.file()!)).toEqual([
      { sshPublicKey: KEY_B },
    ]);

    const reopened = new SidecarSshAccess(client, dir, () => NOW);
    await reopened.authorize(JOB, KEY_C);
    expect(parseAuthorizedKeys(sidecar.file()!)).toEqual([
      { sshPublicKey: KEY_B },
      { sshPublicKey: KEY_C },
    ]);
    expect(await reopened.list(JOB)).toEqual([
      { sshPublicKey: KEY_B },
      { sshPublicKey: KEY_C },
    ]);
  });

  it('leaves a file its last write is intact in alone', async () => {
    const sidecar = keyedSidecar('s1', `restrict,pty ${KEY_A}\n`);
    const { access } = setup(sidecar);

    await access.authorize(JOB, KEY_B);
    const { written } = stored();
    await access.reconcile(JOB);
    // Re-granting what the file already holds changes nothing.
    await access.authorize(JOB, KEY_B);

    expect(sidecar.container.putArchive).toHaveBeenCalledTimes(1);
    expect(stored().written).toEqual(written);
  });

  it('lets a later node write stand: retires what the file contradicts', async () => {
    const sidecar = keyedSidecar('s1', `restrict,pty ${KEY_A}\n`);
    const { access } = setup(sidecar);

    await access.revoke(JOB, KEY_A);
    await access.authorize(JOB, KEY_B);
    await access.authorize(JOB, KEY_C);
    expect(parseAuthorizedKeys(sidecar.file()!)).toEqual([
      { sshPublicKey: KEY_B },
      { sshPublicKey: KEY_C },
    ]);

    // The owner re-authorizes A and revokes B through the node, which
    // replaces the file from its database; C it keeps.
    sidecar.nodeWrites(`restrict,pty ${KEY_A}\nrestrict,pty ${KEY_C}\n`);
    await access.reconcile(JOB);

    expect(Object.keys(stored().overlay)).toEqual([identity(KEY_C)]);
    // What remains is already in the file: not written again.
    expect(sidecar.container.putArchive).toHaveBeenCalledTimes(3);
    expect(parseAuthorizedKeys(sidecar.file()!)).toEqual([
      { sshPublicKey: KEY_A },
      { sshPublicKey: KEY_C },
    ]);
    expect(await access.list(JOB)).toEqual([
      { sshPublicKey: KEY_A },
      { sshPublicKey: KEY_C },
    ]);
  });

  it('applies the overlay to a sidecar the node creates later, once it runs', async () => {
    const first = keyedSidecar('s1', `restrict,pty ${KEY_A}\n`);
    const { docker, state, access } = setup(first);
    await access.authorize(JOB, KEY_B);
    await access.revoke(JOB, KEY_A);

    // The node creates the next operation's sidecar and seeds it from its
    // own database, which knows none of the sidecar's changes.
    const later = keyedSidecar('s2', `restrict,pty ${KEY_A}\n`);
    docker.getContainer.mockImplementation((id: string) =>
      id === 's2' ? later.container : first.container,
    );
    state.listing = [sidecarListing('s1'), sidecarListing('s2', 'created')];

    // Not yet running: the node's seed may still replace the file.
    await access.reconcile(JOB);
    expect(later.container.putArchive).not.toHaveBeenCalled();

    state.listing = [sidecarListing('s1'), sidecarListing('s2')];
    await access.reconcile(JOB);
    expect(parseAuthorizedKeys(later.file()!)).toEqual([
      { sshPublicKey: KEY_B },
    ]);
    // The first sidecar already held the overlay: not written again.
    expect(first.container.putArchive).toHaveBeenCalledTimes(2);

    // Once applied, a reconcile leaves the files alone.
    await access.reconcile(JOB);
    expect(later.container.putArchive).toHaveBeenCalledTimes(1);
  });

  it('does not give a later sidecar an entry the node has overridden', async () => {
    const first = keyedSidecar('s1', `restrict,pty ${KEY_A}\n`);
    const { docker, state, access } = setup(first);
    await access.revoke(JOB, KEY_A);
    await access.authorize(JOB, KEY_B);

    // The node re-authorizes A and drops B, then seeds a new sidecar.
    first.nodeWrites(`restrict,pty ${KEY_A}\n`);
    const later = keyedSidecar('s2', `restrict,pty ${KEY_A}\n`);
    docker.getContainer.mockImplementation((id: string) =>
      id === 's2' ? later.container : first.container,
    );
    state.listing = [sidecarListing('s1'), sidecarListing('s2')];

    await access.reconcile(JOB);

    expect(later.container.putArchive).not.toHaveBeenCalled();
    expect(parseAuthorizedKeys(later.file()!)).toEqual([
      { sshPublicKey: KEY_A },
    ]);
  });

  it('retries a failed write on the next reconcile', async () => {
    const sidecar = keyedSidecar('s1', '');
    const { access } = setup(sidecar);
    sidecar.container.putArchive.mockRejectedValueOnce(new Error('daemon down'));

    await expect(access.authorize(JOB, KEY_A)).rejects.toThrow('daemon down');
    expect(sidecar.file()).toBe('');
    expect(stored().written).toEqual({});

    await access.reconcile(JOB);
    expect(parseAuthorizedKeys(sidecar.file()!)).toEqual([
      { sshPublicKey: KEY_A },
    ]);
  });

  it('forgets the hash of a sidecar that is gone', async () => {
    const one = keyedSidecar('s1');
    const two = keyedSidecar('s2');
    const { state, access } = setup(one, two);

    await access.authorize(JOB, KEY_A);
    expect(Object.keys(stored().written)).toEqual(['s1', 's2']);

    state.listing = [sidecarListing('s2')];
    await access.reconcile(JOB);
    expect(Object.keys(stored().written)).toEqual(['s2']);
  });

  it('touches nothing on reconcile without an overlay', async () => {
    const sidecar = keyedSidecar('s1', '');
    const { docker, access } = setup(sidecar);

    await access.reconcile(JOB);

    expect(docker.listContainers).not.toHaveBeenCalled();
  });

  it('lists the overlay alone before the job has an SSH sidecar', async () => {
    const { state, access } = setup();
    state.listing = [];

    await access.authorize(JOB, KEY_A);
    await access.authorize(JOB, KEY_B);
    await access.revoke(JOB, KEY_A);

    expect(await access.list(JOB)).toEqual([{ sshPublicKey: KEY_B }]);
  });

  it('re-authorizing a key the node seeded replaces it by identity', async () => {
    const sidecar = keyedSidecar('s1', `restrict,pty ${KEY_A}\n`);
    const { access } = setup(sidecar);

    await access.authorize(JOB, `${KEY_A.split(' ').slice(0, 2).join(' ')} renamed`, LATER);

    expect(parseAuthorizedKeys(sidecar.file()!)).toEqual([
      {
        sshPublicKey: `${KEY_A.split(' ').slice(0, 2).join(' ')} renamed`,
        expiresAt: LATER,
      },
    ]);
  });

  it('drops expired grants', async () => {
    let now = NOW;
    const sidecar = keyedSidecar('s1');
    const { client } = setup(sidecar);
    const access = new SidecarSshAccess(client, dir, () => now);

    await access.authorize(JOB, KEY_A, LATER);
    now = Date.parse(LATER) + 1;

    expect(await access.list(JOB)).toEqual([]);
  });

  it('refuses invalid keys and sets over the limits', async () => {
    const sidecar = keyedSidecar('s1');
    const { access } = setup(sidecar);

    await expect(access.authorize(JOB, 'not a key')).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      access.authorize(JOB, KEY_A, '2020-01-01T00:00:00Z'),
    ).rejects.toMatchObject({ status: 400 });

    // Eleven distinct keys: one more than MAX_SSH_PUBLIC_KEYS.
    const lines = Array.from({ length: 10 }, (_, i) =>
      `restrict,pty ${generatedKey(i)}`,
    ).join('\n');
    const full = keyedSidecar('s2', `${lines}\n`);
    const { access: fullAccess } = setup(full);
    await expect(fullAccess.authorize(JOB, KEY_A)).rejects.toMatchObject({
      status: 400,
    });
    expect(full.container.putArchive).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, `ssh-${JOB}.json`))).toBe(false);
  });

  it('does not write when a key file cannot be read', async () => {
    const sidecar = keyedSidecar('s1', '');
    sidecar.container.getArchive.mockRejectedValue(
      Object.assign(new Error('daemon down'), { statusCode: 500 }),
    );
    const { access } = setup(sidecar);

    await expect(access.authorize(JOB, KEY_A)).rejects.toThrow('daemon down');
    expect(sidecar.container.putArchive).not.toHaveBeenCalled();
  });
});

/** A key's identity: its algorithm and blob. */
function identity(key: string): string {
  return key.split(' ').slice(0, 2).join(' ');
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** A distinct valid ed25519 public key line for index `i`. */
function generatedKey(i: number): string {
  const name = Buffer.from('ssh-ed25519');
  const blob = Buffer.alloc(4 + name.length + 4 + 32);
  blob.writeUInt32BE(name.length, 0);
  name.copy(blob, 4);
  blob.writeUInt32BE(32, 4 + name.length);
  blob.fill(i + 1, 8 + name.length);
  return `ssh-ed25519 ${blob.toString('base64')} k${i}`;
}
