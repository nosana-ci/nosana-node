import { VOLUME_TARGET_RESERVED_ROOTS } from '@nosana/types';

import type { OpVolumeTarget } from '../cloudVolumes/volumeAttachments.js';
import { SIDECAR_VOLUME_PATH } from '../rclone/rcloneSidecarOptions.js';

/** volume-bind's exit code for a target that cannot hold a mount, such as a file. */
export const TARGET_UNUSABLE_EXIT_CODE = 3;

/**
 * A container's main process, as the host's PID namespace sees it, with the
 * container's full ID: volume-bind refuses the PID unless it still belongs to
 * that container, so a PID reused after the container stopped is never acted on.
 */
export type ContainerProcess = { pid: number; containerId: string };

/**
 * A volume as its rclone sidecar's main process sees it. volume-bind copies
 * the mount from there, in the sidecar's namespace, which only the node
 * controls, never from the op container, whose paths the job controls.
 */
export type VolumeInSidecar = { sidecar: ContainerProcess; path: string };

/** The volume of the sidecar whose main process is `sidecar`. */
export function volumeInSidecar(sidecar: ContainerProcess): VolumeInSidecar {
  return { sidecar, path: SIDECAR_VOLUME_PATH };
}

/**
 * volume-bind's arguments to mount the volume at `attachment.target` in the
 * container whose main process is `job`. The reserved roots go along
 * because a symlink in the container can lead a valid path into one, which
 * only volume-bind, resolving the path there, can see.
 */
export function buildBindArgs(
  job: ContainerProcess,
  attachment: OpVolumeTarget,
  volume: VolumeInSidecar,
): string[] {
  return [
    'bind',
    ...(attachment.readonly ? ['--readonly'] : []),
    ...VOLUME_TARGET_RESERVED_ROOTS.flatMap((root) => ['--reserved', root]),
    processArg(job),
    attachment.target,
    processArg(volume.sidecar),
    volume.path,
  ];
}

/**
 * volume-bind's arguments to remove the volume from `attachment.target`.
 * Without the volume, whose sidecar is gone, only a dead FUSE mount there is
 * removed.
 */
export function buildUnbindArgs(
  job: ContainerProcess,
  attachment: OpVolumeTarget,
  volume: VolumeInSidecar | undefined,
): string[] {
  const args = ['unbind', processArg(job), attachment.target];
  return volume ? [...args, processArg(volume.sidecar), volume.path] : args;
}

function processArg({ pid, containerId }: ContainerProcess): string {
  return `${pid}:${containerId}`;
}
