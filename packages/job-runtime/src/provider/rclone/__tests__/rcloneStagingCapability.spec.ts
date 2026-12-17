import { describe, expect, it } from 'vitest';

import {
  checkStagingCapability,
  isPathOnPropagatingMount,
} from '../rcloneStagingCapability.js';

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
  it('disables staging on TEE runtimes (SEV-SNP, SEV-GUEST)', async () => {
    for (const teeRuntime of ['SEV-SNP', 'SEV-GUEST']) {
      const cap = await checkStagingCapability('/tmp/volumes', { teeRuntime });
      expect(cap.supported).toBe(false);
    }
  });

  it('rejects non-containerized Linux hosts whose backing mount is private', async () => {
    const cap = await checkStagingCapability('/var/private/job/volumes', {
      platform: 'linux',
      isContainerized: async () => false,
      readMountInfo: async () => SAMPLE_MOUNTINFO,
    });
    expect(cap).toEqual({
      supported: false,
      reason: 'Host mount for "/var/private/job/volumes" is not a shared or slave mount',
    });
  });

  it('allows non-containerized Linux hosts on shared mounts and containerized non-TEE runtimes', async () => {
    await expect(
      checkStagingCapability('/tmp/job/volumes', {
        platform: 'linux',
        isContainerized: async () => false,
        readMountInfo: async () => SAMPLE_MOUNTINFO,
      }),
    ).resolves.toEqual({ supported: true });

    await expect(
      checkStagingCapability('/host/volumes', {
        platform: 'linux',
        isContainerized: async () => true,
        readMountInfo: async () => SAMPLE_MOUNTINFO,
      }),
    ).resolves.toEqual({ supported: true });
  });
});
