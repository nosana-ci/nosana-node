import fs from 'fs';
import os from 'os';
import { LowSync } from 'lowdb/lib';
import { JSONFileSyncPreset } from 'lowdb/node';

import type { ResourceHistory, VolumeResource } from '@nosana/job-runtime/resources';
import type { VmRecord } from '@nosana/vm-orchestrator';

import { CudaCheckSuccessResponse } from '../types/index.js';

import { pkg } from '../../static/index.js';

export type NodeDb = {
  resources: Resources;
  /**
   * The last job this node submitted a result for. An RPC can still answer
   * its run for a while after, and the node must not take that for a job it
   * still holds (see RunHandler).
   */
  finishedJob?: string;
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
  /**
   * The VM each job's runtime runs in, by job address (VmJobRuntime): QEMU
   * outlives the node process, and the next one attaches to it from here or
   * reaps it.
   */
  vms: { [jobAddress: string]: VmRecord };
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

/** The cache records, shared with a job's sidecar (see @nosana/job-runtime/resources). */
export type { ResourceHistory, VolumeResource };
export type { VmRecord };

const initial_state: NodeDb = {
  resources: {
    images: {},
    volumes: {},
    containers: {},
    vms: {},
  },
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
  /** The node's data directory, the database's and the jobs' runtime sockets'. */
  public readonly dir: string;

  constructor(configLocation: string) {
    if (configLocation[0] === '~') {
      configLocation = configLocation.replace('~', os.homedir());
    }
    this.dir = configLocation;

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
    if (!this.db.data.resources.vms) {
      this.db.data.resources.vms = {};
    }

    // A job's records are its runtime's now. Node versions that ran jobs
    // themselves kept them here.
    for (const legacy of ['flows', 'sshKeyGrants', 'sshHostKeys']) {
      delete (this.db.data as Record<string, unknown>)[legacy];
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
