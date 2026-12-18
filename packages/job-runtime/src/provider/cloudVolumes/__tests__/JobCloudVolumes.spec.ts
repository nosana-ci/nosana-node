import { describe, expect, it, vi } from 'vitest';

import {
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
} from '../../rclone/rcloneConfig.js';
import type { SidecarMountRequest } from '../../rclone/RcloneMountManager.js';
import type { ActiveRcloneMount } from '../../rclone/rcloneSidecarLayout.js';
import { rcloneMountId, type S3RcloneSpec } from '../../rclone/rcloneVolumeSpec.js';
import type { ContainerVolumeBinds } from '../../volumeBinds/ContainerVolumeBinds.js';
import {
  CloudVolumeLimitError,
  JobCloudVolumes,
  LiveVolumeChangesUnsupportedError,
} from '../JobCloudVolumes.js';
import type { VolumeAttachment } from '../volumeAttachments.js';

const spec = (volumeName: string, remotePath = 'bucket/data'): S3RcloneSpec => ({
  volumeName,
  remotePath,
  region: 'auto',
  accessKeyId: 'key-id',
  secretAccessKey: 'secret',
  forcePathStyle: false,
});

const target = (opId: string, path: string, readonly = false) => ({ opId, target: path, readonly });
const attached = (
  kind: VolumeAttachment['kind'],
  opId: string,
  path: string,
  readonly = false,
): VolumeAttachment => ({ ...target(opId, path, readonly), kind });

/** An in-memory stand-in for `RcloneMountManager`: one sidecar per name, started on demand. */
function createMounts() {
  const active = new Map<string, ActiveRcloneMount>();
  let started = 0;
  async function startOrReuse(s: S3RcloneSpec, request: SidecarMountRequest) {
    const mountId = rcloneMountId(s);
    const existing = active.get(s.volumeName);
    if (existing && existing.mountId !== mountId) {
      throw new RcloneVolumeConflictError(s.volumeName);
    }
    const mount = { ...(existing ?? fakeMount(s.volumeName, mountId, ++started)), attachments: request.attachments };
    active.set(s.volumeName, mount);
    return mount;
  }
  const mounts = {
    list: vi.fn(async () => [...active.values()]),
    find: vi.fn(async (name: string) => active.get(name)),
    volumeNames: vi.fn(() => new Set(active.keys())),
    mount: vi.fn(startOrReuse),
    setAttachments: vi.fn(async (name: string, attachments: readonly VolumeAttachment[]) => {
      const mount = active.get(name);
      if (!mount) throw new RcloneVolumeNotFoundError(name);
      const updated = { ...mount, attachments };
      active.set(name, updated);
      return updated;
    }),
    unmount: vi.fn(async (name: string) => {
      if (!active.delete(name)) throw new RcloneVolumeNotFoundError(name);
      return { name, flushed: true };
    }),
  };
  return { mounts, active, startOrReuse, sidecarsStarted: () => started };
}

function fakeMount(volumeName: string, mountId: string, n: number): ActiveRcloneMount {
  return {
    mountId,
    volumeName,
    containerName: `rclone-job-${volumeName}`,
    cacheVolumeName: `cache-${volumeName}`,
    hostDataDir: `/host/rclone/${volumeName}/mnt/data`,
    localMntData: `/local/rclone/${volumeName}/mnt/data`,
    localRcDir: `/local/rclone/${volumeName}/rc`,
    localRcSocket: `/local/rclone/${volumeName}/rc/rclone.sock`,
    attachments: [],
    mountedAt: `2026-01-01T00:00:0${n}.000Z`,
    secrets: [],
  };
}

function createBinds() {
  return {
    bind: vi.fn<ContainerVolumeBinds['bind']>(async () => undefined),
    unbind: vi.fn<ContainerVolumeBinds['unbind']>(async () => undefined),
    rebindContainer: vi.fn<ContainerVolumeBinds['rebindContainer']>(async () => undefined),
    opsWithoutRunningContainer: vi.fn<ContainerVolumeBinds['opsWithoutRunningContainer']>(async () => []),
  };
}

function createFixture(options: { binds?: boolean; maxVolumes?: number } = {}) {
  const { mounts, active, startOrReuse, sidecarsStarted } = createMounts();
  const binds = createBinds();
  const reportNodeError = vi.fn();
  const volumes = new JobCloudVolumes(mounts, {
    binds: options.binds === false ? undefined : (binds as unknown as ContainerVolumeBinds),
    maxVolumes: options.maxVolumes,
    reportNodeError,
  });
  return { volumes, mounts, active, binds, reportNodeError, startOrReuse, sidecarsStarted };
}

describe('JobCloudVolumes', () => {
  it('applies the volume cap to definition mounts too', async () => {
    const { volumes } = createFixture({ maxVolumes: 1 });
    await volumes.ensureMount(spec('a'), target('trainer', '/a'));
    await expect(volumes.ensureMount(spec('b'), target('trainer', '/b'))).rejects.toBeInstanceOf(
      CloudVolumeLimitError,
    );
  });

  it('refuses definition mounts overlapping a live attachment', async () => {
    const { volumes } = createFixture();
    await volumes.mountLive(spec('a'), [target('trainer', '/data')]);
    await expect(volumes.ensureMount(spec('b'), target('trainer', '/data/models'))).rejects.toBeInstanceOf(
      RcloneVolumeConflictError,
    );
  });

  it('reserves definition mounts against concurrent live mounts', async () => {
    const { volumes, mounts, startOrReuse } = createFixture({ maxVolumes: 1 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const starting = new Promise<void>((resolve) => { entered = resolve; });
    mounts.mount.mockImplementationOnce(async (s, request) => {
      entered();
      await held;
      return startOrReuse(s, request);
    });
    const definition = volumes.ensureMount(spec('a'), target('trainer', '/a'));
    await starting;
    try {
      await expect(volumes.mountLive(spec('b'), [target('trainer', '/b')])).rejects.toBeInstanceOf(
        CloudVolumeLimitError,
      );
    } finally {
      release();
      await definition;
    }
  });

  it("records a definition volume where the op's new container binds it", async () => {
    const { volumes, active } = createFixture();

    await expect(volumes.ensureMount(spec('datasets'), target('trainer', '/data', true))).resolves.toBe(
      '/host/rclone/datasets/mnt/data',
    );
    await volumes.ensureMount(spec('datasets'), target('eval', '/in'));

    expect(active.get('datasets')?.attachments).toEqual([
      attached('definition', 'eval', '/in'),
      attached('definition', 'trainer', '/data', true),
    ]);
  });

  describe('a job definition update that carries a volume mounted live', () => {
    it('reuses its sidecar and makes the attachment a definition one', async () => {
      const { volumes, mounts, active, binds, sidecarsStarted } = createFixture();
      await volumes.mountLive(spec('datasets'), [target('trainer', '/home/data'), target('eval', '/in', true)]);
      expect(binds.bind).toHaveBeenCalledWith('datasets', [
        attached('live', 'trainer', '/home/data'),
        attached('live', 'eval', '/in', true),
      ]);

      await volumes.detachOp('trainer');
      const hostPath = await volumes.ensureMount(spec('datasets'), target('trainer', '/home/data'));

      expect(hostPath).toBe('/host/rclone/datasets/mnt/data');
      expect(sidecarsStarted()).toBe(1);
      expect(mounts.unmount).not.toHaveBeenCalled();
      expect(binds.unbind).not.toHaveBeenCalled();
      expect(active.get('datasets')?.attachments).toEqual([
        attached('live', 'eval', '/in', true),
        attached('definition', 'trainer', '/home/data'),
      ]);
      await expect(
        volumes.mountLive(spec('datasets'), [target('trainer', '/home/data'), target('eval', '/in', true)]),
      ).resolves.toMatchObject({ alreadyMounted: true });
    });

    it('replaces its sidecar when the definition configures the volume differently', async () => {
      const { volumes, mounts, active, binds, sidecarsStarted } = createFixture();
      await volumes.mountLive(spec('datasets'), [target('trainer', '/home/data'), target('eval', '/in')]);

      await volumes.detachOp('trainer');
      await volumes.ensureMount(spec('datasets', 'other-bucket'), target('trainer', '/home/data'));

      expect(binds.unbind).toHaveBeenCalledWith('datasets', [attached('live', 'eval', '/in')]);
      expect(mounts.unmount).toHaveBeenCalledWith('datasets');
      expect(sidecarsStarted()).toBe(2);
      expect(active.get('datasets')).toMatchObject({
        mountId: rcloneMountId(spec('datasets', 'other-bucket')),
        attachments: [attached('definition', 'trainer', '/home/data')],
      });
    });

    it('leaves out a volume unmounted in the meantime, until it is mounted live again', async () => {
      const { volumes, mounts, binds } = createFixture();
      await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));

      await volumes.unmountLive('datasets');
      expect(binds.unbind).toHaveBeenCalledWith('datasets', [attached('definition', 'trainer', '/data')]);
      expect(mounts.unmount).toHaveBeenCalledWith('datasets');

      await volumes.detachOp('trainer');
      await expect(volumes.ensureMount(spec('datasets'), target('trainer', '/data'))).resolves.toBeUndefined();
      expect(mounts.mount).toHaveBeenCalledTimes(1);

      await volumes.mountLive(spec('datasets'), [target('eval', '/in')]);
      await expect(volumes.ensureMount(spec('datasets'), target('trainer', '/data'))).resolves.toBe(
        '/host/rclone/datasets/mnt/data',
      );
    });

    it('mounts a volume unmounted live again once a new job definition runs', async () => {
      const { volumes } = createFixture();
      await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));
      await volumes.unmountLive('datasets');

      await volumes.followNewDefinition(new Set(['datasets']));
      await volumes.detachOp('trainer');

      await expect(volumes.ensureMount(spec('datasets'), target('trainer', '/data'))).resolves.toBe(
        '/host/rclone/datasets/mnt/data',
      );
    });

    it('takes down, for a new job definition, the volumes it drops that no operation has any longer', async () => {
      const { volumes, mounts, binds } = createFixture();
      await volumes.ensureMount(spec('kept'), target('trainer', '/kept'));
      await volumes.ensureMount(spec('dropped'), target('trainer', '/dropped'));
      await volumes.mountLive(spec('outlives'), [target('sidecar', '/live')]);
      await volumes.detachOp('trainer');

      await volumes.followNewDefinition(new Set(['kept']));

      expect(mounts.unmount.mock.calls).toEqual([['dropped']]);
      expect((await volumes.list()).map(({ name }) => name)).toEqual(['kept', 'outlives']);
      expect(binds.unbind).toHaveBeenCalledWith('dropped', []);
    });

    it('lets an unmount that arrives while the container is being set up wait for it, then remove the volume', async () => {
      const { volumes, mounts, startOrReuse } = createFixture();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      mounts.mount.mockImplementationOnce(async (s, request) => {
        await held;
        return startOrReuse(s, request);
      });

      const creating = volumes.ensureMount(spec('datasets'), target('trainer', '/data'));
      const unmounting = volumes.unmountLive('datasets');
      await Promise.resolve();
      expect(mounts.unmount).not.toHaveBeenCalled();
      release();

      await expect(creating).resolves.toBe('/host/rclone/datasets/mnt/data');
      await expect(unmounting).resolves.toEqual({ name: 'datasets', flushed: true });
      await expect(volumes.list()).resolves.toEqual([]);
      await expect(volumes.ensureMount(spec('datasets'), target('trainer', '/data'))).resolves.toBeUndefined();
    });
  });

  it('forgets where an op had volumes when it gets a new container', async () => {
    const { volumes, active } = createFixture();
    await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));
    await volumes.mountLive(spec('models'), [target('trainer', '/models'), target('eval', '/models')]);

    await volumes.detachOp('trainer');

    expect(active.get('datasets')?.attachments).toEqual([]);
    expect(active.get('models')?.attachments).toEqual([attached('live', 'eval', '/models')]);
  });

  it('refuses a live mount of a name already mounted otherwise', async () => {
    const { volumes } = createFixture();
    await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));

    await expect(volumes.mountLive(spec('datasets'), [target('trainer', '/data')])).resolves.toMatchObject({
      alreadyMounted: true,
      volume: { name: 'datasets', ops: [{ id: 'trainer', target: '/data', readonly: false }] },
    });
    await expect(volumes.mountLive(spec('datasets'), [target('trainer', '/other')])).rejects.toBeInstanceOf(
      RcloneVolumeConflictError,
    );
    await expect(
      volumes.mountLive(spec('datasets', 'other-bucket'), [target('trainer', '/data')]),
    ).rejects.toBeInstanceOf(RcloneVolumeConflictError);
  });

  it("refuses a live target on, over or under another volume's in the same op", async () => {
    const { volumes, mounts } = createFixture();
    await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));

    await expect(volumes.mountLive(spec('models'), [target('trainer', '/data/models')])).rejects.toThrow(
      'Operation "trainer" already has a volume on, over or under /data/models',
    );
    await volumes.mountLive(spec('models'), [target('eval', '/data/models')]);
    expect(mounts.mount).toHaveBeenCalledTimes(2);
  });

  it('counts definition volumes towards the cap on live mounts', async () => {
    const { volumes } = createFixture({ maxVolumes: 2 });
    await volumes.ensureMount(spec('a'), target('trainer', '/a'));
    await volumes.mountLive(spec('b'), [target('trainer', '/b')]);

    await expect(volumes.mountLive(spec('c'), [target('trainer', '/c')])).rejects.toBeInstanceOf(
      CloudVolumeLimitError,
    );
  });

  it('takes a live mount down again when binding it fails', async () => {
    const { volumes, mounts, binds } = createFixture();
    binds.bind.mockRejectedValueOnce(new Error('bind failed'));

    await expect(volumes.mountLive(spec('datasets'), [target('trainer', '/data')])).rejects.toThrow(
      'bind failed',
    );
    expect(binds.unbind).toHaveBeenCalledWith('datasets', [attached('live', 'trainer', '/data')]);
    expect(mounts.unmount).toHaveBeenCalledWith('datasets');
  });

  it('refuses live changes on a node without volume binds, but still lists and serves definitions', async () => {
    const { volumes } = createFixture({ binds: false });

    await expect(volumes.mountLive(spec('datasets'), [target('trainer', '/data')])).rejects.toBeInstanceOf(
      LiveVolumeChangesUnsupportedError,
    );
    await expect(volumes.unmountLive('datasets')).rejects.toBeInstanceOf(
      LiveVolumeChangesUnsupportedError,
    );
    await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));
    await expect(volumes.list()).resolves.toMatchObject([{ name: 'datasets' }]);
  });

  it('answers an unmount of a volume not mounted with not found', async () => {
    const { volumes } = createFixture();

    await expect(volumes.unmountLive('datasets')).rejects.toBeInstanceOf(RcloneVolumeNotFoundError);
  });

  it('takes up the volumes of a resumed op only when they serve its definition', async () => {
    const { volumes, active } = createFixture();
    await volumes.mountLive(spec('datasets'), [target('trainer', '/data')]);
    await volumes.mountLive(spec('models'), [target('eval', '/models')]);

    await volumes.adoptMounts('trainer', [
      { spec: spec('datasets'), target: '/data', readonly: true },
      { spec: spec('models', 'other-bucket'), target: '/models', readonly: false },
    ]);

    expect(active.get('datasets')?.attachments).toEqual([attached('definition', 'trainer', '/data', true)]);
    expect(active.get('models')?.attachments).toEqual([attached('live', 'eval', '/models')]);
  });

  it('refuses a live mount into an operation with no running container', async () => {
    const { volumes, binds, mounts } = createFixture();
    binds.opsWithoutRunningContainer.mockResolvedValueOnce(['eval']);

    await expect(volumes.mountLive(spec('datasets'), [target('eval', '/in')])).rejects.toThrow(
      'Operation "eval" has no running container to mount into',
    );
    expect(mounts.mount).not.toHaveBeenCalled();
  });

  it('reconnects a volume whose sidecar died, replacing its dead copies wherever it was mounted', async () => {
    const { volumes, binds, mounts, active } = createFixture();
    await volumes.ensureMount(spec('datasets'), target('trainer', '/data'));
    await volumes.mountLive(spec('datasets'), [target('trainer', '/data')]);
    binds.bind.mockClear();
    // The manager finds the sidecar dead and starts another, which mounted later.
    const dead = await mounts.find('datasets');
    if (!dead) throw new Error('expected the live mount to be active');
    mounts.mount.mockImplementationOnce(async (_s, request) => {
      const replaced = { ...dead, attachments: request.attachments, mountedAt: '2026-01-01T00:00:09.000Z' };
      active.set('datasets', replaced);
      return replaced;
    });

    const again = await volumes.mountLive(spec('datasets'), [target('trainer', '/data')]);

    expect(again.alreadyMounted).toBe(true);
    const everywhere = [attached('definition', 'trainer', '/data')];
    expect(binds.unbind).toHaveBeenCalledExactlyOnceWith('datasets', everywhere);
    expect(binds.bind).toHaveBeenCalledExactlyOnceWith('datasets', everywhere);
    expect(binds.unbind.mock.invocationCallOrder[0]).toBeLessThan(binds.bind.mock.invocationCallOrder[0]);
  });

  it('rebinds each volume in a restarted container, reporting one that fails', async () => {
    const { volumes, binds, reportNodeError } = createFixture();
    await volumes.mountLive(spec('a'), [target('trainer', '/a')]);
    await volumes.mountLive(spec('b'), [target('trainer', '/b')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    binds.rebindContainer.mockRejectedValueOnce(new Error('no namespace'));

    await volumes.rebindContainer('c-1');

    expect(binds.rebindContainer.mock.calls.map(([id, [volume]]) => [id, volume?.name])).toEqual([
      ['c-1', 'a'],
      ['c-1', 'b'],
    ]);
    expect(reportNodeError).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
