import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import {
  checkStagingCapability,
  isPathOnPropagatingMount,
  probeContainerRslaveSupport,
  StagingRootController,
} from '../rcloneStagingCapability.js';
import { opStagingDirKey } from '../rcloneOpTargets.js';

const SAMPLE_MOUNTINFO = [
  '25 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw',
  '88 25 0:42 / /tmp rw,nosuid,nodev shared:44 - tmpfs tmpfs rw',
  '99 25 259:3 / /var/private rw,relatime - ext4 /dev/nvme0n1p3 rw',
  '105 99 259:4 / /var/private/slave rw,relatime master:12 - ext4 /dev/nvme0n1p4 rw',
].join('\n');

describe('isPathOnPropagatingMount', () => {
  it('picks the longest matching mountpoint and checks shared:/master: tags', () => {
    expect(isPathOnPropagatingMount(SAMPLE_MOUNTINFO, '/root/.nosana/jobs/1/volumes')).toBe(true);
    expect(isPathOnPropagatingMount(SAMPLE_MOUNTINFO, '/tmp/job/volumes')).toBe(true);
    expect(isPathOnPropagatingMount(SAMPLE_MOUNTINFO, '/var/private/job/volumes')).toBe(false);
    expect(isPathOnPropagatingMount(SAMPLE_MOUNTINFO, '/var/private/slave/job/volumes')).toBe(true);
  });
});

describe('checkStagingCapability', () => {
  it('disables staging only on VM-isolated SEV-SNP containers, while allowing SEV-GUEST inside a CVM', async () => {
    const snp = await checkStagingCapability('/tmp/volumes', {
      teeRuntime: 'SEV-SNP',
      platform: 'linux',
      isContainerized: () => false,
      readMountInfo: async () => SAMPLE_MOUNTINFO,
    });
    expect(snp.supported).toBe(false);

    const guest = await checkStagingCapability('/tmp/volumes', {
      teeRuntime: 'SEV-GUEST',
      platform: 'linux',
      isContainerized: () => false,
      readMountInfo: async () => SAMPLE_MOUNTINFO,
    });
    expect(guest).toEqual({ supported: true });
  });

  it('rejects non-containerized Linux hosts whose backing mount is private', async () => {
    const cap = await checkStagingCapability('/var/private/job/volumes', {
      platform: 'linux',
      isContainerized: () => false,
      readMountInfo: async () => SAMPLE_MOUNTINFO,
    });
    expect(cap).toEqual({
      supported: false,
      reason: 'Host mount for "/var/private/job/volumes" is not a shared or slave mount',
    });
  });

  it('allows non-containerized Linux hosts on shared mounts', async () => {
    await expect(
      checkStagingCapability('/tmp/job/volumes', {
        platform: 'linux',
        isContainerized: () => false,
        readMountInfo: async () => SAMPLE_MOUNTINFO,
      }),
    ).resolves.toEqual({ supported: true });
  });
});

describe('probeContainerRslaveSupport and StagingRootController', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) await fs.rm(d, { recursive: true, force: true });
    }
  });

  function createProbeOrchestration(logsOutput: string | Error) {
    const runContainer = vi.fn(async () => {
      if (logsOutput instanceof Error) throw logsOutput;
      return {
        id: 'probe-1',
        wait: vi.fn(async () => ({ StatusCode: 0 })),
        logs: vi.fn(async () => Buffer.from(logsOutput)),
      };
    });
    return {
      orchestration: {
        resolveHostPath: vi.fn(async (p: string) => p),
        doesContainerExist: vi.fn(async () => false),
        stopAndDeleteContainer: vi.fn(async () => undefined),
        runContainer,
      } as unknown as ContainerOrchestrationInterface,
      pullImage: vi.fn(async () => undefined),
    };
  }

  it('accepts a probe container whose /mnt/check mountinfo carries master:', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-probe-'));
    dirs.push(dir);
    const { orchestration, pullImage } = createProbeOrchestration(
      '745 736 0:43 /volumes /mnt/check ro,nosuid,nodev master:82 - tmpfs tmpfs rw',
    );

    const result = await probeContainerRslaveSupport(path.join(dir, 'volumes'), {
      orchestration,
      pullImage,
      image: 'rclone/rclone:1.68.2',
      jobId: 'job-1',
    });

    expect(result).toEqual({ supported: true });
    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledWith('probe-1');
  });

  it('rejects when probe container mountinfo lacks master: (unpatched Podman) or runContainer throws (private Docker host)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-probe-'));
    dirs.push(dir);

    const unpatched = createProbeOrchestration(
      '745 736 0:43 /volumes /mnt/check ro,nosuid,nodev - ext4 /dev/sda1 rw',
    );
    const unpatchedRes = await probeContainerRslaveSupport(path.join(dir, 'v1'), {
      ...unpatched,
      image: 'rclone/rclone:1.68.2',
      jobId: 'job-2',
    });
    expect(unpatchedRes.supported).toBe(false);

    const privateDocker = createProbeOrchestration(
      new Error('path /host/volumes is mounted on /host but it is not a shared mount'),
    );
    const privateRes = await probeContainerRslaveSupport(path.join(dir, 'v2'), {
      ...privateDocker,
      image: 'rclone/rclone:1.68.2',
      jobId: 'job-3',
    });
    expect(privateRes.supported).toBe(false);
    expect('transient' in privateRes ? privateRes.transient : undefined).toBe(false);

    const rateLimited = createProbeOrchestration(new Error('429 Too Many Requests'));
    const transientRes = await probeContainerRslaveSupport(path.join(dir, 'v3'), {
      ...rateLimited,
      image: 'rclone/rclone:1.68.2',
      jobId: 'job-4',
    });
    expect(transientRes).toMatchObject({ supported: false, transient: true });
  });

  it('does not cache transient probe failures so later operations can retry, while caching definite results', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-probe-'));
    dirs.push(dir);
    const checkSupport = vi
      .fn()
      .mockResolvedValueOnce({ supported: false as const, reason: 'pull failed', transient: true })
      .mockResolvedValueOnce({ supported: true as const });
    const controller = new StagingRootController(
      { resolveHostPath: async (p) => p },
      dir,
      checkSupport,
    );

    const opDir = path.join(dir, 'volumes', opStagingDirKey('trainer'));
    expect(await controller.ensureOpRoot('trainer')).toBeUndefined();
    expect(await controller.ensureOpRoot('trainer')).toBe(opDir);
    expect(await controller.ensureOpRoot('trainer')).toBe(opDir);
    expect(checkSupport).toHaveBeenCalledTimes(2);
  });

  it('skips staging root only for VM-isolated SEV-SNP ops and allows SEV-GUEST ops', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-probe-'));
    dirs.push(dir);
    const checkSupport = vi.fn(async () => ({ supported: true as const }));
    const controller = new StagingRootController(
      { resolveHostPath: async (p) => p },
      dir,
      checkSupport,
    );

    const opDir = path.join(dir, 'volumes', opStagingDirKey('trainer'));
    expect(await controller.ensureOpRoot('trainer', 'SEV-SNP')).toBeUndefined();
    expect(checkSupport).not.toHaveBeenCalled();
    expect(await controller.ensureOpRoot('trainer', 'SEV-GUEST')).toBe(opDir);
    expect(await controller.ensureOpRoot('trainer', undefined)).toBe(opDir);
  });
});
