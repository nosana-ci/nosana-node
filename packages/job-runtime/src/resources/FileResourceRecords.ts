import { RESOURCE_CHANGES_VERSION } from '../host/contract.js';
import { readJson, writeJsonAtomic } from '../utils/files.js';
import type {
  ResourceCacheChanges,
  ResourceCacheSnapshot,
  ResourceHistory,
  ResourceRecords,
  VolumeResource,
} from './records.js';

/**
 * The sidecar's copy of the node's cache records: the snapshot the node took
 * as the job started, and over it everything the job changed. Each change is
 * written to `file` as it happens, so the node learns of every volume the job
 * made however the job ends, and a sidecar that restarts keeps what it
 * already pulled.
 */
export class FileResourceRecords implements ResourceRecords {
  private readonly images: Record<string, ResourceHistory>;
  private readonly volumes: Record<string, VolumeResource>;
  private readonly changes: ResourceCacheChanges;

  constructor(
    snapshot: ResourceCacheSnapshot,
    private readonly file: string,
  ) {
    this.changes = readJson<ResourceCacheChanges>(file) ?? {
      version: RESOURCE_CHANGES_VERSION,
      images: {},
      volumes: {},
    };
    this.images = { ...snapshot.images };
    for (const [image, record] of Object.entries(this.changes.images)) {
      if (record) this.images[image] = record;
      else delete this.images[image];
    }
    this.volumes = { ...snapshot.volumes };
    for (const [key, record] of Object.entries(this.changes.volumes)) {
      if (record) this.volumes[key] = record;
      else delete this.volumes[key];
    }
  }

  listImageResources(): Record<string, ResourceHistory> {
    return this.images;
  }

  getImageResource(image: string): ResourceHistory | undefined {
    return this.images[image];
  }

  updateImageResource(image: string, fields: Partial<ResourceHistory>): void {
    const record = { ...this.images[image], ...fields } as ResourceHistory;
    this.images[image] = record;
    this.changes.images[image] = record;
    this.save();
  }

  deleteImageResource(image: string): void {
    delete this.images[image];
    this.changes.images[image] = null;
    this.save();
  }

  listVolumeResources(): Record<string, VolumeResource> {
    return this.volumes;
  }

  getVolumeResource(key: string): VolumeResource | undefined {
    return this.volumes[key];
  }

  updateVolumeResource(key: string, fields: Partial<VolumeResource>): void {
    const record = { ...this.volumes[key], ...fields } as VolumeResource;
    this.volumes[key] = record;
    this.changes.volumes[key] = record;
    this.save();
  }

  deleteVolumeResource(key: string): void {
    delete this.volumes[key];
    this.changes.volumes[key] = null;
    this.save();
  }

  private save(): void {
    writeJsonAtomic(this.file, this.changes);
  }
}
