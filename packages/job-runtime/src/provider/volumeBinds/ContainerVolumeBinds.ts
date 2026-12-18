import {
  JOB_LABEL,
  OP_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import type { OpVolumeTarget, VolumeAttachment } from '../cloudVolumes/volumeAttachments.js';
import { volumeSidecarName } from '../rclone/rcloneSidecarLayout.js';
import { runVolumeBind, type VolumeBindRunner } from './runVolumeBind.js';
import {
  buildBindArgs,
  buildUnbindArgs,
  TARGET_UNUSABLE_EXIT_CODE,
  volumeInSidecar,
  type ContainerProcess,
  type VolumeInSidecar,
} from './volumeBindCommand.js';

export type ContainerVolumeBindsOptions = {
  orchestration: ContainerOrchestrationInterface;
  jobId: string;
  /** Runs volume-bind; a child process of the sidecar by default. */
  runVolumeBind?: VolumeBindRunner;
};

/** A volume and where operations see it, as `rebindContainer` needs it. */
export type AttachedVolume = {
  name: string;
  /** When its sidecar started: live attachments are older than containers created later. */
  mountedAt: string;
  attachments: readonly VolumeAttachment[];
};

/** Raised when a target path cannot hold a mount, which only the requester can change. */
export class VolumeBindTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VolumeBindTargetError';
  }
}

/** Raised when volume-bind fails for any other reason. */
export class VolumeBindError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VolumeBindError';
  }
}

/** An op container that is running, and its main process as the sidecar sees it. */
type RunningContainer = { opId: string | undefined; process: ContainerProcess; createdAt: number };

/**
 * Changes the volumes of op containers that are already running. volume-bind
 * copies each volume's mount from its rclone sidecar and makes the change
 * inside the op container's mount namespace (see volume-bind/README.md); the
 * op's container gains or loses the mount and nothing else.
 */
export class ContainerVolumeBinds {
  constructor(private readonly options: ContainerVolumeBindsOptions) {}

  /** Mounts the volume at each target in the running containers of its operation. Safe to repeat. */
  public async bind(volumeName: string, targets: readonly OpVolumeTarget[]): Promise<void> {
    for (const target of targets) {
      for (const { process } of await this.runningContainersOf(target.opId)) {
        await this.bindIn(process, volumeName, target);
      }
    }
  }

  /**
   * Removes the volume from each target in the running containers of its
   * operation, however it got there, leaving any other mount at those paths
   * alone.
   */
  public async unbind(volumeName: string, targets: readonly OpVolumeTarget[]): Promise<void> {
    for (const target of targets) {
      for (const { process } of await this.runningContainersOf(target.opId)) {
        await this.unbindIn(process, volumeName, target);
      }
    }
  }

  /**
   * Mounts again, in a container that has just (re)started, each volume its
   * operation has and that the container's own binds cannot give it: a
   * restart discards what was mounted live, and a bind made at creation leads
   * to the mountpoint of the sidecar of that time, empty once another
   * replaced it. A container created after the volume's sidecar mounted has
   * it from its binds, so it gets nothing here.
   */
  public async rebindContainer(
    containerId: string,
    volumes: readonly AttachedVolume[],
  ): Promise<void> {
    const container = await this.runningContainer(containerId);
    if (!container) return;
    for (const volume of volumes) {
      if (container.createdAt > Date.parse(volume.mountedAt)) continue;
      const own = volume.attachments.filter(({ opId }) => opId === container.opId);
      for (const target of own) await this.bindIn(container.process, volume.name, target);
    }
  }

  /** Those of `opIds` with no running container, which a live mount has nothing to go into. */
  public async opsWithoutRunningContainer(opIds: readonly string[]): Promise<string[]> {
    const idle: string[] = [];
    for (const opId of opIds) {
      if ((await this.runningContainersOf(opId)).length === 0) idle.push(opId);
    }
    return idle;
  }

  /** The labels of this job's op containers, whose starts call for a rebind. */
  public opContainerLabels(): string[] {
    return [`${JOB_LABEL}=${this.options.jobId}`, OP_LABEL];
  }

  private async bindIn(
    job: ContainerProcess,
    volumeName: string,
    target: OpVolumeTarget,
  ): Promise<void> {
    const volume = await this.volumeOf(volumeName);
    if (!volume) {
      throw new VolumeBindError(
        `Could not bind volume "${volumeName}" at ${target.target} in operation "${target.opId}": its rclone sidecar is not running`,
      );
    }
    await this.run('bind', buildBindArgs(job, target, volume), volumeName, target);
  }

  private async unbindIn(
    job: ContainerProcess,
    volumeName: string,
    target: OpVolumeTarget,
  ): Promise<void> {
    const volume = await this.volumeOf(volumeName);
    await this.run('unbind', buildUnbindArgs(job, target, volume), volumeName, target);
  }

  /** Undefined while the volume's rclone sidecar is not running. */
  private async volumeOf(volumeName: string): Promise<VolumeInSidecar | undefined> {
    const name = volumeSidecarName(this.options.jobId, volumeName);
    if (!(await this.options.orchestration.doesContainerExist(name))) return undefined;
    const sidecar = await this.runningContainer(name);
    return sidecar && volumeInSidecar(sidecar.process);
  }

  private async runningContainersOf(opId: string): Promise<RunningContainer[]> {
    const listed = await this.options.orchestration.listContainersByLabels([
      `${JOB_LABEL}=${this.options.jobId}`,
      `${OP_LABEL}=${opId}`,
    ]);
    const running = await Promise.all(listed.map(({ Id }) => this.runningContainer(Id)));
    return running.filter((container) => container !== undefined);
  }

  /** Undefined for a container that stopped since it was listed. */
  private async runningContainer(containerId: string): Promise<RunningContainer | undefined> {
    const info = await this.options.orchestration.getContainer(containerId).inspect();
    if (!info.State.Running || info.State.Pid <= 0) return undefined;
    return {
      opId: info.Config.Labels?.[OP_LABEL],
      process: { pid: info.State.Pid, containerId: info.Id },
      createdAt: Date.parse(info.Created),
    };
  }

  private async run(
    action: 'bind' | 'unbind',
    args: string[],
    volumeName: string,
    target: OpVolumeTarget,
  ): Promise<void> {
    const run = this.options.runVolumeBind ?? runVolumeBind;
    const { exitCode, output } = await run(args);
    if (exitCode === 0) return;
    const reason = `Could not ${action} volume "${volumeName}" at ${target.target} in operation "${target.opId}": ${output || `exit code ${exitCode}`}`;
    throw exitCode === TARGET_UNUSABLE_EXIT_CODE
      ? new VolumeBindTargetError(reason)
      : new VolumeBindError(reason);
  }
}
