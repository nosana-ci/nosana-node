import { createPrivateKey } from 'crypto';
import { describe, expect, it } from 'vitest';

import {
  createSingleFileTar,
  createSshSidecarProxy,
  extractSshPublicKeys,
  generateSshHostKey,
  getSshHostname,
  getSshSidecarName,
  replaceSshAuthorizedKeys,
  seedSshSidecar,
  SSH_SIDECAR_KEYS_DIR,
} from '../sshSidecar.js';

describe('sshSidecar', () => {
  const publicKeyA =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';
  const publicKeyB =
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDQAjcAjRCK1yuJ7O9S23qk4eWzUJhI8GAZVZh5t3IyqfggfM0wLWie6FC4wmNuIfTrMAlRoAJqNQakXTdpKQOfeu5+mQ6isMgaU9EIu0O+xuelSwJS4xXmLb+Nbvc0awopJpPLvJ3+s0iKENJ7dzzRqOGWdROKC3rb7z9UL1A3GvLImXuRQesgjThXKmi7uUu8Fnv4A/vsWu8kGnBV8WeKZzvDv5p/rBJs6cvyyBATPpvgnCAYVUQcKAXVqHwJpZSAaHpyzjpcc73yw+D861l7mTV3s1dACTaiLF/6tdo6F4EdvxVCyuMiyTlcKv+YtuolPAcKRxBgNpyaM19VLb+v user-b';

  it('extracts SSH public keys from supported job definition fields', () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: [publicKeyA, 'not-a-key'],
      },
      global: {
        ssh: {
          authorized_keys: `${publicKeyB}\n${publicKeyA}`,
        },
      },
    });

    expect(keys).toStrictEqual([publicKeyA, publicKeyB]);
  });

  it('rejects malformed authorized_keys entries', () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: [
          'no-port-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a',
          'ssh-ed25519 not-base64 user-a',
          'ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABAQDQAjcAjRCK1yuJ7O9S23qk4eWzUJhI8GAZVZh5t3IyqfggfM0wLWie6FC4wmNuIfTrMAlRoAJqNQakXTdpKQOfeu5+mQ6isMgaU9EIu0MgaU9EIu0O+xuelSwJS4xXmLb+Nbvc0awopJpPLvJ3+s0iKENJ7dzzRqOGWdROKC3rb7z9UL1A3GvLImXuRQesgjThXKmi7uUu8Fnv4A/vsWu8kGnBV8WeKZzvDv5p/rBJs6cvyyBATPpvgnCAYVUQcKAXVqHwJpZSAaHpyzjpcc73yw+D861l7mTV3s1dACTaiLF/6tdo6F4EdvxVCyuMiyTlcKv+YtuolPAcKRxBgNpyaM19VLb+v user-a',
          'ssh-dss AAAAB3NzaC1kc3MAAACBAK user-a',
          publicKeyA,
        ],
      },
    });

    expect(keys).toStrictEqual([publicKeyA]);
  });

  it('rejects oversized key sets', () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: Array.from({ length: 11 }, (_, index) =>
          publicKeyA.replace('user-a', `user-${index}`),
        ),
      },
    });

    expect(keys).toStrictEqual([]);
  });

  it('derives the sidecar name and SSH hostname of an operation', () => {
    expect(getSshSidecarName('test-job', 1)).toBe('frpc-test-job-1');
    expect(getSshHostname('test-job', 1, 'node.k8s.dev.nos.ci')).toBe(
      'test-job-1-ssh.node.k8s.dev.nos.ci',
    );
  });

  it('atomically replaces the sidecar keys and encodes UTC expiry', async () => {
    const commands: string[][] = [];
    let contents = '';
    const container = {
      putArchive: async (stream: NodeJS.ReadableStream) => {
        contents = readTarFileContent(await streamToBuffer(stream));
      },
      exec: async ({ Cmd }: { Cmd: string[] }) => {
        commands.push(Cmd);
        return {
          start: async () => (await import('stream')).Readable.from([]),
          inspect: async () => ({ ExitCode: 0 }),
        };
      },
    } as any;
    await replaceSshAuthorizedKeys(container, [
      { sshPublicKey: publicKeyA },
      { sshPublicKey: publicKeyB, expiresAt: '2026-08-30T12:30:45.000Z' },
    ]);
    expect(contents).toBe(
      `restrict,pty ${publicKeyA}\nrestrict,pty,expiry-time="20260830123045Z" ${publicKeyB}\n`,
    );
    expect(commands[0]).toContain(`${SSH_SIDECAR_KEYS_DIR}/authorized_keys`);
    expect(commands[0][2]).toContain('mv -f');
    await replaceSshAuthorizedKeys(container, []);
    expect(contents).toBe('');
  });

  it('generates an ed25519 host key and seeds a sidecar with it and the keys in one archive', async () => {
    const hostKey = generateSshHostKey();
    expect(hostKey).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
    expect(createPrivateKey(hostKey).asymmetricKeyType).toBe('ed25519');
    expect(generateSshHostKey()).not.toBe(hostKey);

    let archive: Buffer | undefined;
    let destination: string | undefined;
    const container = {
      putArchive: async (stream: NodeJS.ReadableStream, options: { path: string }) => {
        archive = await streamToBuffer(stream);
        destination = options.path;
      },
      exec: async () => {
        throw new Error('a created container cannot exec');
      },
    } as any;

    await seedSshSidecar(container, {
      hostKey,
      keys: [{ sshPublicKey: publicKeyA }],
    });

    expect(destination).toBe(SSH_SIDECAR_KEYS_DIR);
    expect(readTarFiles(archive!)).toStrictEqual({
      host_key: hostKey,
      authorized_keys: `restrict,pty ${publicKeyA}\n`,
    });
  });

  it('rejects an unsuccessful sidecar exec', async () => {
    const container = {
      putArchive: async () => {},
      exec: async () => ({
        start: async () => (await import('stream')).Readable.from([]),
        inspect: async () => ({ ExitCode: 1 }),
      }),
    } as any;
    await expect(replaceSshAuthorizedKeys(container, [])).rejects.toThrow(
      'Failed to apply',
    );
  });

  it('builds a valid single-file ustar archive', () => {
    const content = Buffer.from('hello\n', 'utf8');
    const tar = createSingleFileTar('file.txt', content, 0o600);

    // header + one content block + 1024-byte trailer
    expect(tar.length).toBe(512 + 512 + 1024);
    expect(readTarFileName(tar)).toBe('file.txt');
    expect(tar.toString('ascii', 257, 262)).toBe('ustar');
    expect(readTarFileContent(tar)).toBe('hello\n');

    // checksum must match the recomputed value (with placeholder spaces)
    const stored = parseInt(tar.toString('ascii', 148, 154).trim(), 8);
    const header = Buffer.from(tar.subarray(0, 512));
    header.write('        ', 148, 8, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    expect(stored).toBe(sum);
  });

  it('generates the per-operation tcpmux/httpconnect FRP proxy for SSH', () => {
    expect(
      createSshSidecarProxy('job-id', 1, 'node.k8s.dev.nos.ci'),
    ).toStrictEqual({
      name: 'ssh-job-id-1',
      type: 'tcpmux',
      multiplexer: 'httpconnect',
      localIp: '127.0.0.1',
      localPort: 22,
      customDomain: 'job-id-1-ssh.node.k8s.dev.nos.ci',
    });
  });
});

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function readTarFileName(tar: Buffer): string {
  const raw = tar.toString('utf8', 0, 100);
  const end = raw.indexOf('\0');
  return end === -1 ? raw : raw.slice(0, end);
}

function readTarFileContent(tar: Buffer): string {
  const size = parseInt(tar.toString('ascii', 124, 135).trim(), 8);
  return tar.toString('utf8', 512, 512 + size);
}

function readTarFiles(tar: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const name = readTarFileName(tar.subarray(offset));
    if (!name) break;
    const size = parseInt(tar.toString('ascii', offset + 124, offset + 135).trim(), 8);
    files[name] = tar.toString('utf8', offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
