import { describe, expect, it, vi } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import {
  buildMountProbeOptions,
  isFuseMountFsType,
  verifyRcloneMountPropagated,
} from '../rcloneMountProbe.js';

function createProbeOrchestration(output: string) {
  const container = {
    id: 'probe-1',
    wait: vi.fn(async () => ({ StatusCode: 0 })),
    logs: vi.fn(async () => Buffer.from(output, 'utf8')),
  };
  const orchestration = {
    name: 'podman',
    doesContainerExist: vi.fn(async () => false),
    runContainer: vi.fn(async () => container),
    stopAndDeleteContainer: vi.fn(async () => undefined),
  } as unknown as ContainerOrchestrationInterface;
  return { orchestration, container };
}

describe('rcloneMountProbe', () => {
  it('recognizes FUSE mountinfo filesystem types and rejects local filesystems', () => {
    expect(isFuseMountFsType('fuse.rclone')).toBe(true);
    expect(isFuseMountFsType('fuse')).toBe(true);
    expect(isFuseMountFsType('ext4')).toBe(false);
    expect(isFuseMountFsType('xfs')).toBe(false);
    expect(isFuseMountFsType('overlay')).toBe(false);
    expect(isFuseMountFsType('')).toBe(false);
  });

  it('builds a locked-down read-only probe container mounting hostMntData', () => {
    const opts = buildMountProbeOptions(
      'rclone/rclone:1.68.2',
      '/root/.nosana/jobs/job-1/rclone/abc/mnt/data',
      'rclone-job-1-abc-probe',
    );
    expect(opts.HostConfig).toMatchObject({
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      Mounts: [
        {
          Type: 'bind',
          Source: '/root/.nosana/jobs/job-1/rclone/abc/mnt/data',
          Target: '/mnt/check',
          ReadOnly: true,
        },
      ],
    });
  });

  it('succeeds and removes the probe container when sibling sees fuse.rclone', async () => {
    const { orchestration } = createProbeOrchestration('fuse.rclone\n');

    await verifyRcloneMountPropagated({
      orchestration,
      image: 'rclone/rclone:1.68.2',
      hostMntData: '/root/.nosana/jobs/j1/rclone/m1/mnt/data',
      containerName: 'rclone-j1-m1-probe',
    });

    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledWith('probe-1');
  });

  it('fails loudly with not a shared mount and cleans up when sibling sees ext4', async () => {
    const { orchestration } = createProbeOrchestration('ext4\n');

    await expect(
      verifyRcloneMountPropagated({
        orchestration,
        image: 'rclone/rclone:1.68.2',
        hostMntData: '/root/.nosana/jobs/j1/rclone/m1/mnt/data',
        containerName: 'rclone-j1-m1-probe',
      }),
    ).rejects.toThrow(/did not propagate.*ext4.*not a shared mount/);

    expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledWith('probe-1');
  });
});
