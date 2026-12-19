import { OP_LABEL } from '@nosana/container-orchestrator';
import type { Container } from 'dockerode';

import type { JobVolumesPort, MountedVolumeView } from '../types.js';
import { normalizeContainerPath } from './containerPath.js';
import {
  ContainerFilesError,
  type ContainerFilesInfo,
  type ContainerMountView,
} from './types.js';

export type VolumeLookup = Pick<JobVolumesPort, 'list'>;

/** Live binds happen outside the engine and may be absent from inspect. */
export async function inspectContainerFilesInfo(
  container: Container,
  volumes?: VolumeLookup,
): Promise<ContainerFilesInfo> {
  try {
    const [info, active] = await Promise.all([
      container.inspect(),
      volumes?.list(),
    ]);
    const mounts = engineMounts(info.Mounts);
    if (active) addVolumeMounts(mounts, active, info.Config.Labels?.[OP_LABEL]);

    const workingDir = info.Config.WorkingDir?.trim();
    return {
      workingDir: workingDir?.startsWith('/')
        ? normalizeContainerPath(workingDir, 'workingDir')
        : '/',
      user: info.Config.User?.trim() || 'root',
      mounts: [...mounts.values()].sort((a, b) =>
        a.destination.localeCompare(b.destination),
      ),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Container filesystem inspection failed: ${detail}`);
    throw new ContainerFilesError(
      'Could not inspect container filesystem info',
      502,
    );
  }
}

function engineMounts(raw: ContainerMountViewInput[]) {
  if (!Array.isArray(raw)) throw new Error('Missing container mounts');
  const mounts = new Map<string, ContainerMountView>();
  for (const mount of raw) {
    if (typeof mount.RW !== 'boolean') {
      throw new Error('Missing mount access mode');
    }
    const destination = normalizeContainerPath(
      mount.Destination,
      'mount destination',
    );
    mounts.set(destination, {
      destination,
      type: mount.Type || 'unknown',
      readonly: !mount.RW,
    });
  }
  return mounts;
}

type ContainerMountViewInput = {
  Destination: string;
  RW: boolean;
  Type?: string;
};

function addVolumeMounts(
  mounts: Map<string, ContainerMountView>,
  volumes: MountedVolumeView[],
  op: string | undefined,
): void {
  if (!op) throw new Error('Missing operation label');
  for (const volume of volumes) {
    for (const attachment of volume.ops) {
      if (attachment.id !== op) continue;
      const destination = normalizeContainerPath(
        attachment.target,
        'volume target',
      );
      const existing = mounts.get(destination);
      mounts.set(destination, {
        destination,
        type: existing?.type ?? volume.type,
        readonly: attachment.readonly || existing?.readonly === true,
      });
    }
  }
}

/** Numeric Config.User values only. Archive ownership otherwise defaults to root. */
export function numericOwner(user: string): { uid: number; gid: number } {
  const [rawUid, rawGid] = user.split(':');
  if (!/^\d+$/.test(rawUid)) return { uid: 0, gid: 0 };
  const uid = Number(rawUid);
  return { uid, gid: rawGid && /^\d+$/.test(rawGid) ? Number(rawGid) : uid };
}
