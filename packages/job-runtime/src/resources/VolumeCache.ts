import { Presets } from 'cli-progress';
import type { ContainerCreateOptions } from 'dockerode';
import type {
  HFResource,
  OllamaResource,
  RequiredResource,
  Resource,
  S3Base,
  S3Resource,
  S3WithBucket,
  S3WithBuckets,
} from '@nosana/kit';
import {
  liveAbortSignal,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import {
  buildDownloadError,
  describeContainerState,
  describeResource,
  describeUnreportedExit,
  findReportedErrors,
  ResourceDownloadError,
} from './downloadErrors.js';
import { convertFromBytes } from './helpers/convertFromBytes.js';
import { createHFArgs } from './helpers/createHFArgs.js';
import { createOllamaArgs } from './helpers/createOllamaArgs.js';
import { createResourceName } from './helpers/createResourceName.js';
import { createS3Args } from './helpers/createS3Args.js';
import { ProgressBarReporter } from './progressBarReporter.js';
import type { ResourceRecords } from './records.js';
import { ActiveVolumeTracker } from './reclaim/ActiveVolumeTracker.js';
import type { ReclaimHandler } from './reclaim/ReclaimServer.js';
import { withReclaimSocketSession } from './reclaim/reclaimSocketSession.js';

export {
  describeContainerState,
  describeUnreportedExit,
  findReportedErrors,
  ResourceDownloadError,
};

/**
 * What a job does with the resource cache: the volume a resource is kept in,
 * downloaded (or synced) by the resource manager image, and the record of it.
 * The node's VolumeManager holds one, and adds the market's volumes and the
 * cache's upkeep around it.
 */
export class VolumeCache {
  /** Keys of the volumes the market requires: shared, and never expired. */
  protected marketVolumes: Set<string>;
  protected progressBarReporter: ProgressBarReporter;
  private readonly reclaimSocketDir?: string;
  private readonly onReclaim?: ReclaimHandler;
  private readonly activeVolumes = new ActiveVolumeTracker();

  constructor(
    protected containerOrchestration: ContainerOrchestrationInterface,
    protected repository: ResourceRecords,
    /** The image that downloads resources into volumes. */
    readonly resourceManagerImage: string,
    options: {
      marketVolumes?: Iterable<string>;
      /** Its calls are the download progress in the logs. */
      progressBarReporter?: ProgressBarReporter;
      /** Directory where a unix socket is served for `resource-manager` to request reclamation. */
      reclaimSocketDir?: string;
      /** Handler invoked when `resource-manager` posts to `RECLAIM_SOCKET`. */
      onReclaim?: ReclaimHandler;
    } = {},
  ) {
    this.marketVolumes = new Set(options.marketVolumes);
    this.progressBarReporter = options.progressBarReporter ?? new ProgressBarReporter();
    this.reclaimSocketDir = options.reclaimSocketDir;
    this.onReclaim = options.onReclaim;
  }

  /** Resource keys and Docker volume names of downloads currently in progress. */
  get activeProtectedVolumes(): ReadonlySet<string> {
    return this.activeVolumes.keys;
  }

  /** Keys of the volumes the market requires, which every project may reuse. */
  get marketVolumeKeys(): string[] {
    return [...this.marketVolumes];
  }

  /**
   * Takes the keys of the volumes the market requires. The node learns them
   * only once it has fetched the market's resources, after the cache was
   * built; a job's cache is built with them instead.
   */
  public setMarketVolumes(keys: Iterable<string>): void {
    this.marketVolumes = new Set(keys);
  }

  /**
   * The DB key a job's resource must use, locking a resource to one project
   * when it must not be shared across projects.
   *
   * Two things force a lock. A writable (`allowWrite`) mount can leave the job's
   * own bytes in the cached volume, so a later job reusing it could be handed
   * code an earlier project planted. An auth-gated resource is private to the
   * credentials that fetched it, so a later job reusing the cache would read
   * private data without presenting its own credentials. Either way the first
   * such use claims the resource for its project — the volume is tagged and
   * moved to a project-scoped key, which frees the shared key for the clean copy
   * the next project downloads with its own credentials.
   *
   * Claiming renames the DB entry only; the Docker volume and its contents stay
   * in place, so the claiming project inherits the already-downloaded data with
   * no re-download. The next use of the shared key pays for a fresh pull.
   *
   * Once a project holds a claim, every later job of that project reuses it —
   * read-only ones included, even public ones that would not have locked on
   * their own. The claimed copy holds only what this project's own jobs put
   * there, so reusing it leaks nothing across projects and spares the project a
   * second download of a resource it already has.
   *
   * A resource with no claim for this project and nothing forcing one (a public,
   * read-only mount) and market preloads stay on the shared key, reused freely.
   */
  public resolveResourceKey(
    resource: Resource,
    project?: string,
    lockToProject = false,
  ): string {
    const sharedKey = createResourceName(resource);

    if (!project) {
      return sharedKey;
    }

    const claimedKey = `${sharedKey}::${project}`;

    // Already claimed by this project on an earlier job — reuse it, writes and
    // all, whatever this job's own lock state. This is what lets a later
    // read-only job read back a copy an earlier writable job of the same
    // project produced, rather than re-downloading it.
    if (this.repository.getVolumeResource(claimedKey)) {
      return claimedKey;
    }

    // No claim yet, and nothing forces one: an unlocked (public, read-only)
    // resource stays on the shared key, reused freely across projects.
    if (!lockToProject) {
      return sharedKey;
    }

    // First locked use of this resource by this project. An unclaimed shared
    // volume already holds it: claim it in place rather than re-downloading.
    // Moving it to the project key frees the shared key for the next project's
    // clean copy.
    const shared = this.repository.getVolumeResource(sharedKey);
    if (shared && !shared.project) {
      this.repository.updateVolumeResource(claimedKey, { ...shared, project });
      this.repository.deleteVolumeResource(sharedKey);
    }

    return claimedKey;
  }

  public async createRemoteVolume(
    resource: RequiredResource,
    controller: AbortController,
    resourceKey?: string,
    project?: string,
  ): Promise<string> {
    const resourceName = resourceKey ?? createResourceName(resource);

    // Checked before anything is allocated. Left to the download, an empty repo
    // becomes a request for `/api/models//tree/main` and comes back as a bare
    // 404 with nothing in it naming the resource at fault.
    if (resource.type === 'HF' && !(resource as HFResource).repo) {
      throw new Error(
        `missing repo for HF resource ${describeResource(resource)}`,
      );
    }

    let volumeName: string | undefined =
      this.repository.getVolumeResource(resourceName)?.volume;

    let sync = true;

    if (!volumeName) {
      sync = false;
      const response = await this.containerOrchestration.createVolume();

      // PODMAN returns `name`, Docker returns `Name`.
      volumeName = (response as { name?: string }).name ?? response.Name;

      // Recorded before the download starts, marked pending. Recording only
      // after success left every crash mid-download with a full-size volume
      // the DB had never heard of, which nothing ever swept. A pending entry
      // is resynced when the resource is requested again and expires like any
      // other entry if it never is.
      this.repository.updateVolumeResource(resourceName, {
        volume: volumeName,
        required: this.marketVolumes.has(resourceName),
        lastUsed: new Date(),
        usage: 0,
        pending: true,
        project,
      });
    }

    const resourceManagerImage = this.resourceManagerImage;

    switch (resource.type) {
      case 'S3': {
          const s3Resource = resource as S3Resource;
          if (s3Resource.url) {
            const args = createS3Args(
              volumeName,
              {
                url: s3Resource.url,
                files: (s3Resource as S3Base).files,
                bucket: (s3Resource as S3WithBucket).bucket,
              },
              s3Resource.IAM,
              resourceManagerImage,
            );

            await this.runResourceManagerContainer(
              volumeName,
              resourceName,
              args,
              controller,
              sync,
            );
          } else {
            for (const bucket of (s3Resource as S3WithBuckets).buckets!) {
              const args = createS3Args(
                volumeName,
                { url: bucket.url, files: bucket.files },
                s3Resource.IAM,
                resourceManagerImage,
              );
              await this.runResourceManagerContainer(
                volumeName,
                resourceName,
                args,
                controller,
                sync,
              );
            }
          }

          this.setVolume(resourceName, volumeName, project);
          break;
        }
      case 'HF': {
          const {
            repo,
            revision,
            files: hfFiles,
            accessToken,
          } = resource as HFResource;
          const args = createHFArgs(
            volumeName,
            { repo, revision, files: hfFiles },
            accessToken,
            resourceManagerImage,
          );

          await this.runResourceManagerContainer(
            volumeName,
            resourceName,
            args,
            controller,
            sync,
          );
          this.setVolume(resourceName, volumeName, project);
          break;
        }
      case 'Ollama': {
          const { model } = resource as OllamaResource;
          const args = createOllamaArgs(volumeName, model, resourceManagerImage);

          await this.runResourceManagerContainer(
            volumeName,
            resourceName,
            args,
            controller,
            sync,
          );
          this.setVolume(resourceName, volumeName, project);
          break;
        }
    }

    return volumeName;
  }

  protected async runResourceManagerContainer(
    volume: string,
    name: string,
    args: ContainerCreateOptions,
    controller: AbortController,
    syncing = false,
  ): Promise<void> {
    return this.activeVolumes.track([name, volume], () =>
      withReclaimSocketSession(
        {
          socketDir: this.reclaimSocketDir,
          onReclaim: this.onReclaim,
          orchestration: this.containerOrchestration,
          args,
        },
        (containerArgs) =>
          this.executeResourceManagerContainer(
            volume,
            name,
            containerArgs,
            controller,
            syncing,
          ),
      ),
    );
  }

  private async executeResourceManagerContainer(
    volume: string,
    name: string,
    args: ContainerCreateOptions,
    controller: AbortController,
    syncing: boolean,
  ): Promise<void> {
    const container = await this.containerOrchestration.runContainer(args);

    try {
      const logStream = await container.logs({
        stdout: true,
        stderr: false,
        follow: true,
        abortSignal: liveAbortSignal(controller?.signal),
      });
      this.attachDownloadProgress(logStream, name, syncing);

      const { StatusCode } = await container.wait({
        condition: 'not-running',
        abortSignal: liveAbortSignal(controller?.signal),
      });

      if (StatusCode !== 0) {
        throw await buildDownloadError(container, name, StatusCode);
      }
    } catch (error) {
      this.progressBarReporter.stop(
        `${syncing ? 'Syncing' : 'Downloading'} resource ${name} stopped`,
      );
      await this.containerOrchestration.stopAndDeleteContainer(container.id);
      try {
        await this.containerOrchestration.deleteVolume(volume);
        this.repository.deleteVolumeResource(name);
      } catch {
        // Pending entry stays so the next resync retries or expires it.
      }
      throw error;
    }

    this.progressBarReporter.stop(
      `${syncing ? 'Synced' : 'Downloaded'} resource ${name} completed`,
    );
    await this.containerOrchestration.stopAndDeleteContainer(container.id);
  }

  private attachDownloadProgress(
    logStream: NodeJS.ReadableStream,
    name: string,
    syncing: boolean,
  ): void {
    let start = false;
    let formatSize: 'gb' | 'mb' | 'kb' = 'kb';

    logStream.on('data', (logBuffer: Buffer) => {
      try {
        const logString: string = logBuffer.toString('utf8');
        const logJSON = JSON.parse(logString.slice(8, logString.length - 1));

        if (!start && logJSON.event === 'status') {
          start = true;
          const { value, format } = convertFromBytes(logJSON.size.total);
          formatSize = format;
          this.progressBarReporter.start(
            `${syncing ? 'Syncing' : 'Downloading'} resource ${name}`,
            {
              format: `{bar} {percentage}% | {value}/{total}${format} | {valueFiles}/{totalFiles} files`,
            },
            value,
            0,
            { valueFiles: 0, totalFiles: logJSON.count.total },
            Presets.shades_classic,
          );
        } else if (logJSON.event === 'status') {
          const { value } = convertFromBytes(logJSON.size.current, formatSize);
          this.progressBarReporter.update(value, {
            valueFiles: logJSON.count.current,
          });
        }
      } catch {
        // Ignore partial or non-JSON log frames.
      }
    });
  }

  public async setVolume(
    bucket: string,
    volume: string,
    project?: string,
  ): Promise<void> {
    const volumeObj = this.repository.getVolumeResource(bucket);
    this.repository.updateVolumeResource(bucket, {
      volume,
      required: this.marketVolumes.has(bucket),
      lastUsed: new Date(),
      usage: (volumeObj?.usage ?? 0) + 1,
      // Only a completed sync reaches here, which is what pending means.
      pending: false,
      project,
    });
  }

  public async hasVolume(
    resource: Resource,
    resourceKey?: string,
  ): Promise<boolean> {
    const key = resourceKey ?? createResourceName(resource);
    const volume = this.repository.getVolumeResource(key)?.volume;
    if (!volume) {
      return false;
    }

    const dockerHasVolume = await this.containerOrchestration.hasVolume(volume);

    if (!dockerHasVolume) {
      this.repository.deleteVolumeResource(key);
    }

    return dockerHasVolume;
  }

  public async getVolume(
    resource: RequiredResource | Resource,
    resourceKey?: string,
  ): Promise<string | undefined> {
    return this.repository.getVolumeResource(
      resourceKey ?? createResourceName(resource),
    )?.volume;
  }
}
