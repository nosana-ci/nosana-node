import type { LowSync } from 'lowdb';
import type { ResourceRecords } from '@nosana/job-runtime/resources';

import type {
  ContainerResource,
  NodeDb,
  NodeSpecs,
  ResourceHistory,
  VmRecord,
  VolumeResource,
} from '../db/index.js';
import { reportError } from '../monitoring/reportError.js';
import { isTerminalGone } from '../utils/tolerateBrokenStdio.js';

/** How often an unchanged persist failure is repeated, rather than per write. */
const PERSIST_REPORT_INTERVAL_MS = 5 * 60 * 1000;

/** A dead terminal must not resurrect the throw a caller is containing. */
function printToOperator(message: string): void {
  try {
    console.error(message);
  } catch (error) {
    if (!isTerminalGone(error)) throw error;
  }
}

/**
 * A persist failure and what the operator has to do about this errno. Until it
 * is done the node runs on in-memory state and loses it on restart.
 */
function describePersistFailure(message: string): string {
  let advice = 'Check that the node data directory is writable.';

  if (message.includes('ENOSPC')) {
    advice =
      'The disk is full. Free space on the node — job state cannot be saved until then, ' +
      'and will be lost if the node restarts.';
  } else if (message.includes('EROFS')) {
    advice = 'The node data directory is mounted read-only and must be made writable.';
  }

  return `Failed to save node state: ${message}. ${advice}`;
}

/** The node's own records: its info, and the images, volumes, containers and VMs it keeps. */
export class NodeRepository implements ResourceRecords {
  constructor(private readonly db: LowSync<NodeDb>) {}

  private lastPersistError?: string;
  private lastPersistReportAt = 0;

  /**
   * Write the database to disk, reporting rather than throwing when it cannot.
   *
   * lowdb writes synchronously, so a disk fault throws into container handlers,
   * where it escapes uncaught, and into the awaited flow paths, where it fails
   * the operation. The in-memory update is already applied, so only durability
   * depends on this.
   */
  private persist(): void {
    try {
      this.db.write();
      this.lastPersistError = undefined;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      const now = Date.now();
      const isRepeat =
        message === this.lastPersistError &&
        now - this.lastPersistReportAt < PERSIST_REPORT_INTERVAL_MS;

      if (isRepeat) return;

      this.lastPersistError = message;
      this.lastPersistReportAt = now;

      const description = describePersistFailure(message);

      printToOperator(description);

      void reportError({
        error_type: 'persistFailure',
        error_name: (error as Error)?.name ?? 'Error',
        error_message: description,
        error_stack: (error as Error)?.stack ?? '',
      });
    }
  }

  public getFinishedJob(): string | undefined {
    return this.db.data.finishedJob;
  }

  public setFinishedJob(jobAddress: string): void {
    this.db.data.finishedJob = jobAddress;
    this.persist();
  }

  public getNodeSpecs(): NodeSpecs | undefined {
    return this.db.data.specs;
  }

  public setNodeSpecs(specs: NodeSpecs): void {
    this.db.data.specs = specs;
    this.persist();
  }

  public listImageResources(): { [key: string]: ResourceHistory } {
    return this.getImagesResources();
  }

  public getImagesResources(): { [key: string]: ResourceHistory } {
    return this.db.data.resources.images;
  }

  public getImageResource(image: string): ResourceHistory {
    return this.db.data.resources.images[image];
  }

  public createImageResource(image: string, fields: ResourceHistory): void {
    this.db.data.resources.images[image] = fields;
    this.persist();
  }

  public updateImageResource(
    image: string,
    updatedFields: Partial<ResourceHistory> | ResourceHistory,
  ): void {
    if (!this.db.data.resources.images[image]) {
      this.createImageResource(image, updatedFields as ResourceHistory);
    }
    Object.assign(this.db.data.resources.images[image], updatedFields);
    this.persist();
  }

  public deleteImageResource(image: string): void {
    delete this.db.data.resources.images[image];
    this.persist();
  }

  public listVolumeResources(): { [key: string]: VolumeResource } {
    return this.getVolumesResources();
  }

  public getVolumesResources(): { [key: string]: VolumeResource } {
    return this.db.data.resources.volumes;
  }

  public getVolumeResource(volume: string): VolumeResource {
    return this.db.data.resources.volumes[volume];
  }

  public createVolumeResource(volume: string, fields: VolumeResource): void {
    this.db.data.resources.volumes[volume] = fields;
    this.persist();
  }

  public updateVolumeResource(
    volume: string,
    updatedFields: Partial<VolumeResource> | VolumeResource,
  ): void {
    if (!this.db.data.resources.volumes[volume]) {
      this.createVolumeResource(volume, updatedFields as VolumeResource);
    }
    Object.assign(this.db.data.resources.volumes[volume], updatedFields);
    this.persist();
  }

  public deleteVolumeResource(volume: string): void {
    delete this.db.data.resources.volumes[volume];
    this.persist();
  }

  public getContainersResources(): { [id: string]: ContainerResource } {
    return this.db.data.resources.containers;
  }

  /**
   * Record a container this node started, so a later resync can remove it if a
   * crash leaves it behind. Keyed by the runtime's container id.
   */
  public trackContainer(id: string, fields: Omit<ContainerResource, 'createdAt'>): void {
    this.db.data.resources.containers[id] = { ...fields, createdAt: new Date() };
    this.persist();
  }

  /** Drop a container's record once it has been deliberately removed. */
  public untrackContainer(id: string): void {
    if (!this.db.data.resources.containers[id]) return;
    delete this.db.data.resources.containers[id];
    this.persist();
  }

  /** The VM the job's runtime runs in, while it has one. */
  public getVm(jobAddress: string): VmRecord | undefined {
    return this.db.data.resources.vms[jobAddress];
  }

  /** Record the VM a job's runtime runs in, so a later node process finds it. */
  public setVm(jobAddress: string, record: VmRecord): void {
    this.db.data.resources.vms[jobAddress] = record;
    this.persist();
  }

  /** Drop a job's VM record once the VM is gone. */
  public deleteVm(jobAddress: string): void {
    if (!this.db.data.resources.vms[jobAddress]) return;
    delete this.db.data.resources.vms[jobAddress];
    this.persist();
  }

  /** Every job's VM record, by job address. */
  public listVms(): { [jobAddress: string]: VmRecord } {
    return this.db.data.resources.vms;
  }
}
