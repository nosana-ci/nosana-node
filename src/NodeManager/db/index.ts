import fs from 'fs';
import os from 'os';
import { LowSync } from 'lowdb/lib';
import { JSONFileSyncPreset } from 'lowdb/node';

import { Flow } from '@nosana/sdk';
import { CudaCheckSuccessResponse } from '../types/index.js';

import { pkg } from '../../static/index.js';

export type SshKeyGrant = { sshPublicKey: string; expiresAt?: string };

export type NodeDb = {
  sshKeyGrants?: Record<string, SshKeyGrant[]>;
  /** One SSH host key (PKCS#8 PEM) per job, shared by all of its sidecars. */
  sshHostKeys?: Record<string, string>;
  flows: { [key: string]: Flow };
  resources: Resources;
  info: {
    version: string;
    country: string;
    network: {
      ip: string;
      ping_ms: number;
      download_mbps: number;
      upload_mbps: number;
    };
    system_environment: string;
    cpu: {
      model: string;
      physical_cores: number;
      logical_cores: number;
    };
    disk_gb: number;
    ram_mb: number;
    gpus: CudaCheckSuccessResponse;
    protocol: string;
  };
};

export type Resources = {
  images: { [key: string]: ResourceHistory };
  volumes: { [key: string]: VolumeResource };
  containers: { [id: string]: ContainerResource };
};

/**
 * A container this node started, recorded so a later resync can tear down
 * anything it left behind. Written when the container starts and removed once
 * it is deliberately deleted, so an entry surviving into a resync is a
 * container a crash or restart orphaned.
 *
 * Only job-scoped containers are tracked — op containers, their frpc/bridge
 * sidecars and the resource-download containers. The node's persistent proxies
 * opt out (see `RunContainerArgs.track`), so a resync leaves them running.
 * Tracking by id keeps a node to the containers it owns: a second node on the
 * same host has its own db, and a user's own containers were never recorded.
 */
export type ContainerResource = {
  /** Container name when one was assigned; resource-download containers have none. */
  name?: string;
  createdAt: Date;
};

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

const initial_state: NodeDb = {
  resources: {
    images: {},
    volumes: {},
    containers: {},
  },
  flows: {},
  info: {
    version: pkg.version,
    country: '',
    network: {
      ip: '',
      ping_ms: 0,
      download_mbps: 0,
      upload_mbps: 0,
    },
    system_environment: '',
    cpu: {
      model: '',
      physical_cores: 0,
      logical_cores: 0,
    },
    disk_gb: 0,
    ram_mb: 0,
    gpus: {
      devices: [],
      runtime_version: 0,
      cuda_driver_version: 0,
      nvml_driver_version: '0.0.0',
    },
    protocol: '',
  },
};

export class DB {
  public db: LowSync<NodeDb>;

  constructor(configLocation: string) {
    if (configLocation[0] === '~') {
      configLocation = configLocation.replace('~', os.homedir());
    }

    fs.mkdirSync(configLocation, { recursive: true });

    this.db = JSONFileSyncPreset<NodeDb>(
      `${configLocation}/nosana_db.json`,
      initial_state,
    );

    if (!this.db.data.resources) {
      this.db.data.resources = initial_state.resources;
    }

    // Added after the other resource maps, so a db written before it exists
    // reaches here without one.
    if (!this.db.data.resources.containers) {
      this.db.data.resources.containers = {};
    }

    if (!this.db.data.flows) {
      this.db.data.flows = initial_state.flows;
    }

    if (!this.db.data.info) {
      this.db.data.info = initial_state.info;
    }

    if (this.db.data.info) {
      this.db.data.info = { ...initial_state.info, ...this.db.data.info };
    }

    // @ts-ignore
    if (this.db.data.info.disk) {
      // @ts-ignore
      delete this.db.data.info.disk; // remove old key
    }

    this.db.data.info.version = pkg.version;

    this.db.write();
  }
}
