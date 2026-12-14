import { describeError } from '@nosana/common';

import {
  parseRcloneSizeBytes,
  type RcloneMountReporter,
  type RcloneRcAuth,
  type RcloneSpaceReclaimer,
} from './rcloneConfig.js';
import { postRcloneRc, type VfsStatsResponse } from './rcloneRcClient.js';

const OUT_OF_SPACE_LOG_COOLDOWN_MS = 60_000;

export type WatchedRcloneMount = {
  volumeName: string;
  containerName: string;
  localRcSocket: string;
  rcAuth?: RcloneRcAuth;
};

/**
 * Periodically polls active rclone mounts over their RC sockets so growing VFS
 * caches proactively reclaim disk space. Uses threshold reclamation (`neededBytes`)
 * rather than unconditional `forceEvictOne` so hitting `--vfs-cache-max-size` on a
 * host with ample free disk never wipes cached market images/volumes.
 */
export class RcloneSpaceWatcher {
  private timer?: NodeJS.Timeout;
  private checking = false;
  private lastOutOfSpaceLogAt = 0;

  constructor(
    private readonly getActiveMounts: () => Iterable<WatchedRcloneMount>,
    private readonly reclaimSpace: RcloneSpaceReclaimer,
    private readonly pollIntervalMs: number,
    private readonly cacheMaxSize: string,
    private readonly report?: RcloneMountReporter,
  ) {}

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async poll(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      const state = await this.inspectMountSpace();
      if (state.kind === 'out_of_space') {
        this.reportOutOfSpace(state.volumeName);
        const neededBytes = parseRcloneSizeBytes(this.cacheMaxSize);
        await this.reclaimSpace({ neededBytes }).catch((error) => {
          console.warn(
            `Reactive disk reclamation for rclone failed: ${describeError(error)}`,
          );
        });
      } else if (state.kind === 'active') {
        await this.reclaimSpace({}).catch((error) => {
          console.warn(
            `Periodic rclone disk reclamation failed: ${describeError(error)}`,
          );
        });
      }
    } finally {
      this.checking = false;
    }
  }

  private reportOutOfSpace(volumeName: string): void {
    const now = Date.now();
    if (now - this.lastOutOfSpaceLogAt < OUT_OF_SPACE_LOG_COOLDOWN_MS) return;
    this.lastOutOfSpaceLogAt = now;
    this.report?.(
      'info',
      `Cloud volume "${volumeName}" local cache is low on disk space; reclaiming space`,
    );
  }

  private async inspectMountSpace(): Promise<
    | { kind: 'idle' }
    | { kind: 'active' }
    | { kind: 'out_of_space'; volumeName: string }
  > {
    let hasCachedData = false;
    for (const mount of this.getActiveMounts()) {
      const stats = await postRcloneRc<VfsStatsResponse>(
        mount.localRcSocket,
        '/vfs/stats',
        {},
        { auth: mount.rcAuth },
      ).catch(() => undefined);
      if (stats?.diskCache?.outOfSpace === true) {
        return { kind: 'out_of_space', volumeName: mount.volumeName };
      }
      if ((stats?.diskCache?.bytesUsed ?? 0) > 0) {
        hasCachedData = true;
      }
    }
    return hasCachedData ? { kind: 'active' } : { kind: 'idle' };
  }
}
