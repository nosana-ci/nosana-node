import { createPrivateKey } from 'crypto';
import { describe, expect, it } from 'vitest';

import {
  createTar,
  extractSshPublicKeys,
  generateSshHostKey,
  replaceSshAuthorizedKeys,
  seedSshSidecar,
  withSshSidecar,
  SSH_SIDECAR_KEYS_DIR,
  SSH_SIDECAR_SERVICE,
} from '../sshSidecar.js';
import {
  JOB_LABEL,
  OP_INDEX_LABEL,
  SERVICE_LABEL,
} from '@nosana/container-orchestrator';

describe('sshSidecar', () => {
  const publicKeyA =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';
  const publicKeyB =
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDQAjcAjRCK1yuJ7O9S23qk4eWzUJhI8GAZVZh5t3IyqfggfM0wLWie6FC4wmNuIfTrMAlRoAJqNQakXTdpKQOfeu5+mQ6isMgaU9EIu0O+xuelSwJS4xXmLb+Nbvc0awopJpPLvJ3+s0iKENJ7dzzRqOGWdROKC3rb7z9UL1A3GvLImXuRQesgjThXKmi7uUu8Fnv4A/vsWu8kGnBV8WeKZzvDv5p/rBJs6cvyyBATPpvgnCAYVUQcKAXVqHwJpZSAaHpyzjpcc73yw+D861l7mTV3s1dACTaiLF/6tdo6F4EdvxVCyuMiyTlcKv+YtuolPAcKRxBgNpyaM19VLb+v user-b';

  it('extracts the deduplicated SSH public keys of a job definition', () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: [publicKeyA, 'not-a-key', ` ${publicKeyB}`, publicKeyA],
      },
    });

    expect(keys).toStrictEqual([publicKeyA, publicKeyB]);
    expect(extractSshPublicKeys({})).toStrictEqual([]);
  });

  it('rejects malformed authorized_keys entries', () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: [
          'no-port-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a',
          'ssh-ed25519 not-base64 user-a',
          'ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABAQDQAjcAjRCK1yuJ7O9S23qk4eWzUJhI8GAZVZh5t3IyqfggfM0wLWie6FC4wmNuIfTrMAlRoAJqNQakXTdpKQOfeu5+mQ6isMgaU9EIu0MgaU9EIu0O+xuelSwJS4xXmLb+Nbvc0awopJpPLvJ3+s0iKENJ7dzzRqOGWdROKC3rb7z9UL1A3GvLImXuRQesgjThXKmi7uUu8Fnv4A/vsWu8kGnBV8WeKZzvDv5p/rBJs6cvyyBATPpvgnCAYVUQcKAXVqHwJpZSAaHpyzjpcc73yw+D861l7mTV3s1dACTaiLF/6tdo6F4EdvxVCyuMiyTlcKv+YtuolPAcKRxBgNpyaM19VLb+v user-a',
          'ssh-dss AAAAB3NzaC1kc3MAAACBAK user-a',
          // A newline inside a line would smuggle a second entry into the file.
          publicKeyA.replace(' user-a', '\nuser-a'),
          publicKeyA,
        ],
      },
    });

    expect(keys).toStrictEqual([publicKeyA]);
  });

  it('rejects oversized key sets', () => {
    const keys = extractSshPublicKeys({
      ssh: {
        // Distinct blobs, so identity deduplication keeps all eleven and trips the count limit.
        public_keys: Array.from({ length: 11 }, (_, index) =>
          publicKeyA.replace('VTq5', `VTq${String.fromCharCode(65 + index)}`),
        ),
      },
    });

    expect(keys).toStrictEqual([]);
  });

  it('rewrites the sidecar keys in place and encodes UTC expiry', async () => {
    let files: Record<string, string> = {};
    let destination = '';
    const container = {
      putArchive: async (stream: NodeJS.ReadableStream, options: { path: string }) => {
        files = readTarFiles(await streamToBuffer(stream));
        destination = options.path;
      },
      exec: async () => {
        throw new Error('no exec is needed, so created sidecars work too');
      },
    } as any;
    await replaceSshAuthorizedKeys(container, [
      { sshPublicKey: publicKeyA },
      { sshPublicKey: publicKeyB, expiresAt: '2026-08-30T12:30:45.000Z' },
    ]);
    expect(destination).toBe(SSH_SIDECAR_KEYS_DIR);
    expect(files).toStrictEqual({
      authorized_keys: `restrict,pty ${publicKeyA}\nrestrict,pty,expiry-time="20260830123045Z" ${publicKeyB}\n`,
    });
    await replaceSshAuthorizedKeys(container, []);
    expect(files).toStrictEqual({ authorized_keys: '' });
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

  it('builds a valid ustar archive', () => {
    const content = Buffer.from('hello\n', 'utf8');
    const tar = createTar([{ name: 'file.txt', content, mode: 0o600 }]);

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

  it('turns an operation frpc sidecar config into its SSH sidecar', () => {
    const prepare = async () => {};
    const base = {
      name: 'frpc-job-1',
      cmd: ['/entrypoint.sh'],
      networks: { 'job-1': {} },
      requires_network_mode: true,
      env: { FRP_PROXIES: '[]' },
    };

    expect(
      withSshSidecar(base, {
        jobId: 'job',
        opIndex: 1,
        runtime: { name: 'podman', socketPath: '/run/podman/podman.sock' },
        prepare,
      }),
    ).toStrictEqual({
      ...base,
      restart_policy: 'on-failure',
      env: {
        FRP_PROXIES: '[]',
        SSH_GATEWAY_ENABLED: '1',
        SSHGW_JOB_ID: 'job',
        SSHGW_OP_INDEX: '1',
        DOCKER_HOST: 'unix:///run/podman/podman.sock',
      },
      volumes: [
        {
          type: 'bind',
          name: '/run/podman/podman.sock',
          dest: '/run/podman/podman.sock',
          readonly: true,
        },
      ],
      labels: {
        [JOB_LABEL]: 'job',
        [OP_INDEX_LABEL]: '1',
        [SERVICE_LABEL]: SSH_SIDECAR_SERVICE,
      },
      security: {
        capDrop: ['AUDIT_WRITE', 'MKNOD', 'NET_RAW'],
        pidsLimit: 128,
      },
      beforeStart: prepare,
    });

    const docker = withSshSidecar(base, {
      jobId: 'job',
      opIndex: 0,
      runtime: { name: 'docker', socketPath: '/var/run/docker.sock' },
      prepare,
    });
    expect(docker.env?.DOCKER_HOST).toBe('unix:///var/run/docker.sock');
    expect(docker.volumes?.[0]).toMatchObject({
      name: '/var/run/docker.sock',
      dest: '/var/run/docker.sock',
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
