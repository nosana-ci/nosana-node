import fs from 'fs';
import os from 'os';
import { LowSync } from 'lowdb/lib';
import { JSONFileSyncPreset } from 'lowdb/node';

import { Flow } from '@nosana/sdk';
import { CudaCheckSuccessResponse } from '../types/index.js';

import { pkg } from '../../static/index.js';

export type NodeDb = {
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
};

export type ResourceHistory = {
  lastUsed: Date;
  usage: number;
  required: boolean;
  isPrivate?: boolean;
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
  /**
   * The project address this volume is locked to, set once the resource has
   * been mounted writable (`allowWrite`). A writable mount can leave the job's
   * own bytes behind, so the volume can never again be shared with another
   * project — a later job reusing it could be handed code an earlier project
   * planted. A claimed entry is keyed by resource name and project so a
   * different project falls through to a clean copy of its own. Absent on
   * shared, read-only volumes.
   */
  project?: string;
};

const initial_state: NodeDb = {
  resources: {
    images: {},
    volumes: {},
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
