/**
 * The image and resource cache's records: the node keeps them, a job's
 * sidecar works on a copy of them (see FileResourceRecords) and hands back
 * what it changed.
 */

export type ResourceHistory = {
  lastUsed: Date;
  usage: number;
  required: boolean;
  isPrivate?: boolean;
  /**
   * The project a resource is scoped to when it must not be shared freely
   * across projects. Absent on shared, public resources.
   *
   * For a volume it is set once the resource is mounted writable (`allowWrite`)
   * or fetched from an auth-gated remote: a writable mount can leave the job's
   * own bytes behind, and an auth-gated resource is private to the credentials
   * that fetched it, so the volume is keyed by project and never reused by
   * another — a different project falls through to a clean copy of its own.
   *
   * For a private image it is the project the image was last pulled for. The
   * daemon holds one copy per image reference, so this gates reuse rather than
   * separating storage: a job from a different project must re-authenticate
   * (forcing a pull) before it may reuse the cached copy.
   */
  project?: string;
};

export type VolumeResource = ResourceHistory & {
  volume: string;
  /**
   * True from the moment the Docker volume is created until its download
   * completes. The entry is written before the download starts so that a
   * crash mid-download cannot orphan the volume: a pending entry is resynced
   * when its resource is requested again, and expired like any other entry
   * otherwise. Absent on entries written before this field existed.
   */
  pending?: boolean;
};

/** What the cache code reads and writes of the records. */
export interface ResourceRecords {
  listImageResources(): Record<string, ResourceHistory>;
  getImageResource(image: string): ResourceHistory | undefined;
  updateImageResource(image: string, fields: Partial<ResourceHistory>): void;
  deleteImageResource(image: string): void;
  listVolumeResources(): Record<string, VolumeResource>;
  getVolumeResource(key: string): VolumeResource | undefined;
  updateVolumeResource(key: string, fields: Partial<VolumeResource>): void;
  deleteVolumeResource(key: string): void;
}

/**
 * The node's records as a job starts, and which of them the market requires
 * (shared by every project on the market, and never expired).
 */
export interface ResourceCacheSnapshot {
  images: Record<string, ResourceHistory>;
  volumes: Record<string, VolumeResource>;
  marketImages: string[];
  /** Resource keys (createResourceName), not the resources: no credentials. */
  marketVolumes: string[];
  /** Target free disk space in GiB for automatic LRU reclamation; 0 disables proactive eviction. */
  minDiskSpaceGb?: number;
  /** Node infrastructure images (e.g. job-runtime, frpc, resource-manager) that must never be evicted. */
  protectedImages?: string[];
}

/**
 * What a job changed in the records: each entry it wrote, whole, and `null`
 * for each image or volume entry it deleted. The node writes them back once
 * the job is over, stamped as used then.
 */
export interface ResourceCacheChanges {
  version: number;
  images: Record<string, ResourceHistory | null>;
  volumes: Record<string, VolumeResource | null>;
}
