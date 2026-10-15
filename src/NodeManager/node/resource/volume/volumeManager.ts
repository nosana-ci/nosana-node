import { Presets } from 'cli-progress';
import { ContainerCreateOptions, ContainerInspectInfo } from 'dockerode';
import {
  HFResource,
  OllamaResource,
  Resource,
  S3Base,
  S3Resource,
  S3Unsecure,
  S3WithBucket,
  S3WithBuckets,
} from '@nosana/sdk/dist/types/resources.js';

import { RequiredResource } from '@nosana/sdk';
import { extractLogsAndResultsFromLogBuffer } from '../../utils/extractLogsAndResultsFromLogBuffer.js';
import { applyLoggingProxyToClass } from '../../../monitoring/proxy/loggingProxy.js';
import { ContainerOrchestrationInterface } from '../../../provider/containerOrchestration/interface.js';
import { NodeRepository } from '../../../repository/NodeRepository.js';
import { ProgressBarReporter } from '../../utils/progressBarReporter.js';
import { createResourceName } from '../helpers/createResourceName.js';
import { hasDockerVolume } from '../helpers/hasDockerVolume.js';
import { hoursSinceDate } from '../helpers/hoursSunceDate.js';
import { configs } from '../../../configs/configs.js';
import { nosanaBucket } from '../definition/index.js';
import { convertFromBytes } from '../../utils/convertFromBytes.js';
import { createHFArgs } from '../helpers/createHFArgs.js';
import { createS3Args } from '../helpers/createS3Args.js';
import { createOllamaArgs } from '../helpers/createOllamaArgs.js';
import { liveAbortSignal } from '../../../utils/liveAbortSignal.js';
import { formatTime } from '../../../utils/formatTime.js';

/**
 * Renders the runtime state that says why the download stopped, for inclusion in
 * the error message. A process that is killed rather than failing logs nothing,
 * so this is the only evidence of an OOM; a container the runtime could not
 * create or start logs nothing either, and `State.Error` is Docker's only
 * account of that. The run duration separates a download that died on contact
 * from one the network dropped an hour in.
 *
 * Optional because the caller inspects on a best-effort basis; the fields
 * themselves are always present when it succeeds.
 */
export function describeContainerState(
  state?: ContainerInspectInfo['State'],
): string {
  if (!state) return '';

  const parts = [
    `exitCode: ${state.ExitCode}`,
    `OOMKilled: ${state.OOMKilled}`
  ];

  if (state.Error) {
    parts.push(`error: ${state.Error}`);
  }

  const started = Date.parse(state.StartedAt);
  const finished = Date.parse(state.FinishedAt);

  // Docker reports a container that never started or never finished with the
  // zero timestamp "0001-01-01T00:00:00Z"; a duration across one is noise.
  if (started > 0 && finished >= started) {
    parts.push(`ran for ${formatTime((finished - started) / 1000)}`);
  }

  return ` [${parts.join(', ')}]`;
}

/**
 * The reasons the resource manager gave for failing, if it gave any.
 *
 * It reports failures as a JSON line on stderr — `{"event":"error","message":
 * "..."}` — from every service it implements, then exits non-zero. Parallel
 * download workers can each report their own failure before the run dies, so
 * every such line is collected, in the order logged; the last is the one the
 * run gave up on.
 */
export function findReportedErrors(logs: { log?: string }[]): string[] {
  const messages: string[] = [];

  for (const log of logs) {
    if (log.log?.includes('{"event":"error"')) {
      try {
        const parsed = JSON.parse(log.log.slice(log.log.indexOf('{')));
        if (typeof parsed.message === 'string') messages.push(parsed.message);
      } catch { }
    }
  }

  return messages;
}

/**
 * The fallback reason for a container that died without reporting through the
 * envelope — a crash before the handlers install, or output lost to the kill.
 * The raw stderr tail is the only account left of what happened, so the last
 * few lines ride along rather than being discarded.
 */
export function describeUnreportedExit(
  logs: { log?: string }[],
  statusCode: number,
): string {
  const tail = logs
    .map((entry) => entry.log?.trim())
    .filter((line): line is string => !!line)
    .slice(-3)
    .join(' | ')
    .slice(-400);

  return `no reason reported (exit code ${statusCode})${
    tail ? `; stderr tail: ${tail}` : ''
  }`;
}

/**
 * The op a download is running for. Passed only for job resources — a market
 * preload has no op state to write errors to.
 */
export interface JobContext {
  id: string;
  opIndex: number;
}

/**
 * A resource rendered for an error message. Resources carry credentials (`IAM`,
 * HF `accessToken`), and errors reach the logs and the support channel, so
 * those fields are replaced rather than reported.
 */
function describeResource(resource: RequiredResource): string {
  return JSON.stringify(resource, (key, value) =>
    key === 'IAM' || key === 'accessToken' ? '[hidden]' : value,
  );
}

export class VolumeManager {
  private fetched: boolean = false;
  private market_required_volumes: RequiredResource[] = [];
  private progressBarReporter: ProgressBarReporter;

  constructor(
    private containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
  ) {
    this.progressBarReporter = new ProgressBarReporter();

    applyLoggingProxyToClass(this);
  }

  public async pullMarketRequiredVolumes(
    remoteResources: RequiredResource[],
  ): Promise<void> {
    this.fetched = true;
    this.market_required_volumes = remoteResources;

    const resourceManagerImage = configs().resourceManager.containerImage;
    const hasResourceManagerImage = await this.containerOrchestration.hasImage(
      resourceManagerImage,
    );

    if (!hasResourceManagerImage) {
      await this.containerOrchestration.pullImage(resourceManagerImage);
    }

    const controller = new AbortController();

    const savedVolumes = this.repository.getVolumesResources();
    for (const resource of this.market_required_volumes) {
      // A pending entry is a download that never finished — the volume exists
      // but its contents can't be trusted, so it must be synced, not skipped.
      const saved = savedVolumes[createResourceName(resource)];
      if (!saved || saved.pending) {
        await this.createRemoteVolume(resource, controller);
      }
    }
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
    job?: JobContext,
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
        required: this.market_required_volumes.some(
          (vol) => createResourceName(vol) === resourceName,
        ),
        lastUsed: new Date(),
        usage: 0,
        pending: true,
        project,
      });
    }

    const resourceManagerImage = configs().resourceManager.containerImage;

    switch (resource.type) {
      case 'S3':
        const s3Resource = resource as S3Resource;
        try {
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
              job,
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
                job,
              );
            }
          }

          this.setVolume(resourceName, volumeName, project);
        } catch (err) {
          throw new Error((err as Error).message);
        }
        break;
      case 'HF':
        try {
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
            job,
          );
          this.setVolume(resourceName, volumeName, project);
        } catch (err) {
          throw new Error((err as Error).message);
        }
        break;
      case 'Ollama':
        try {
          const { model } = resource as OllamaResource;
          const args = createOllamaArgs(volumeName, model, resourceManagerImage);

          await this.runResourceManagerContainer(
            volumeName,
            resourceName,
            args,
            controller,
            sync,
            job,
          );
          this.setVolume(resourceName, volumeName, project);
        } catch (err) {
          throw new Error((err as Error).message);
        }
        break;
    }

    return volumeName;
  }

  private async runResourceManagerContainer(
    volume: string,
    name: string,
    args: ContainerCreateOptions,
    controller: AbortController,
    syncing = false,
    job?: JobContext,
  ): Promise<void> {
    const container = await this.containerOrchestration.runContainer(args);

    try {
      const logStream = await container.logs({
        stdout: true,
        stderr: false,
        follow: true,
        abortSignal: liveAbortSignal(controller?.signal),
      });

      let start = false;
      let formatSize: 'gb' | 'mb' | 'kb' = 'kb';

      logStream.on('data', (logBuffer) => {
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
              {
                valueFiles: 0,
                totalFiles: logJSON.count.total,
              },
              Presets.shades_classic,
            );
          } else if (logJSON.event === 'status') {
            const { value } = convertFromBytes(logJSON.size.current, formatSize);

            this.progressBarReporter.update(value, {
              valueFiles: logJSON.count.current,
            });
          }
        } catch (error) { }
      });

      const { StatusCode } = await container.wait({
        condition: 'not-running',
        abortSignal: liveAbortSignal(controller?.signal),
      });

      if (StatusCode !== 0) {
        const errrorBuffer = await container.logs({
          follow: false,
          stdout: false,
          stderr: true,
          tail: 24999,
          timestamps: true,
        });

        const { logs } = extractLogsAndResultsFromLogBuffer(
          errrorBuffer,
          undefined,
        );

        // Read the state before the catch removes it: a killed process logs
        // nothing, so the runtime's own record is the only account of why.
        const state = await container
          .inspect()
          .then(({ State }) => State)
          .catch(() => undefined);

        const reported = findReportedErrors(logs);

        // Written straight to the op state: the summary thrown below quotes
        // only the last reported failure, and parallel download workers can
        // each report their own before the run dies.
        if (job) {
          for (const message of reported) {
            this.repository.updateOpStateError(job.id, job.opIndex, {
              event: 'resource-error',
              message,
            });
          }
        }

        // A non-zero exit is a failed download whether or not the container
        // managed to report a reason, so this must throw either way: returning
        // normally here reports success for an unfinished volume, and the run
        // then fails later with the cause lost.
        const reason =
          reported.at(-1) ?? describeUnreportedExit(logs, StatusCode);

        throw new Error(
          `resource download failed for ${name}: ${reason}${describeContainerState(
            state,
          )}`,
        );
      }
    } catch (error) {
      this.progressBarReporter.stop(
        `${syncing ? 'Syncing' : 'Downloading'} resource ${name} stopped`,
      );

      // Force-removal also stops a download an abort left running, and
      // untracks it so the next resync does not chase a container already gone.
      await this.containerOrchestration.stopAndDeleteContainer(container.id);

      // The volume goes with the failed download, and its entry goes with the
      // volume. If the deletion itself fails, the entry must stay: a pending
      // entry over a leftover volume is resynced or expired later, which is
      // the point of writing it up front.
      try {
        await this.containerOrchestration.deleteVolume(volume);
        this.repository.deleteVolumeResource(name);
      } catch { }

      throw error;
    }

    this.progressBarReporter.stop(
      `${syncing ? 'Synced' : 'Downloaded'} resource ${name} completed`,
    );

    await this.containerOrchestration.stopAndDeleteContainer(container.id);
  }

  public async setVolume(
    bucket: string,
    volume: string,
    project?: string,
  ): Promise<void> {
    const volumeObj = this.repository.getVolumeResource(bucket);
    this.repository.updateVolumeResource(bucket, {
      volume,
      required: this.market_required_volumes.some(
        (vol) => createResourceName(vol) === bucket,
      ),
      lastUsed: new Date(),
      usage: volumeObj?.usage + 1 || 1,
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
  ): Promise<string> {
    return this.repository.getVolumeResource(
      resourceKey ?? createResourceName(resource),
    )?.volume;
  }

  public async pruneVolumes(): Promise<void> {
    const cachedVolumes = await this.containerOrchestration.listVolumes();
    const dbVolume = Object.entries(this.repository.getVolumesResources());

    for (const { Name } of cachedVolumes) {
      const dbEntry = dbVolume.find((vol) => vol[1].volume === Name);

      if (dbEntry && dbEntry[1].required) continue;

      await this.containerOrchestration.deleteVolume(Name);

      if (dbEntry) {
        this.repository.deleteVolumeResource(dbEntry[0]);
      }
    }
  }

  public async resyncResourcesDB(): Promise<void> {
    const savedVolumes = await this.containerOrchestration.listVolumes();

    for (const [resource, value] of Object.entries(
      this.repository.getVolumesResources(),
    )) {
      // RENAME NOSANA S3 BUCKETS TO CLOUDFRONT
      if (resource.includes('s3://nos-ai-models-qllsn32u')) {
        this.repository.updateVolumeResource(
          `${resource.replace('s3://nos-ai-models-qllsn32u', nosanaBucket)}`,
          value,
        );
        this.repository.deleteVolumeResource(resource);
      }
    }

    for (const [resource, { volume, lastUsed, required }] of Object.entries(
      this.repository.getVolumesResources(),
    )) {
      if (!hasDockerVolume(volume, savedVolumes)) {
        this.repository.deleteVolumeResource(resource);
        continue;
      }

      if (
        (!this.fetched && required) ||
        this.market_required_volumes.some(
          (vol) => createResourceName(vol) === resource,
        )
      ) {
        continue;
      }

      const hoursSinceLastUsed = hoursSinceDate(new Date(lastUsed));

      if (hoursSinceLastUsed > 24) {
        try {
          await this.containerOrchestration.deleteVolume(volume);
          // Keyed by resource name — `volume` is the Docker volume ID, which
          // this map is not keyed by, so passing it left the entry behind
          // pointing at a deleted volume.
          this.repository.deleteVolumeResource(resource);
        } catch (err) {
          // The entry is kept so the next resync retries. A leftover container
          // holding the volume is the usual cause, which the container resync
          // that runs first now clears; log rather than swallow so a removal
          // that still fails is visible instead of silently leaking disk.
          console.error(
            `Failed to remove expired volume ${volume}: ${
              (err as Error).message
            }`,
          );
        }
      }
    }
  }
}
