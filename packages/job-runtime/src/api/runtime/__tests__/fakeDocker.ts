import { PassThrough } from 'stream';
import { vi } from 'vitest';

import type { ContainerRuntime } from '../terminal.js';

export const JOB = 'JobAddr1111111111111111111111111111111111111';

/** Encode one Docker multiplexed log frame (non-TTY stream format). */
export function frame(text: string, stream: 1 | 2 = 1): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt8(stream, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/** A raw docker stats line, `cpuDelta` in units of the system delta. */
export function rawStat(cpuPercent: number, read: string, memoryMiB = 100) {
  return JSON.stringify({
    read,
    cpu_stats: {
      cpu_usage: { total_usage: cpuPercent },
      system_cpu_usage: 100,
      online_cpus: 1,
    },
    precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
    memory_stats: { usage: memoryMiB * 1024 * 1024, limit: 1024 ** 3 },
    networks: { eth0: { rx_bytes: 0, tx_bytes: 0 } },
    blkio_stats: { io_service_bytes_recursive: [] },
  });
}

export type FakeContainer = {
  id: string;
  logStreams: PassThrough[];
  statsStreams: PassThrough[];
  logs: ReturnType<typeof vi.fn>;
  stats: ReturnType<typeof vi.fn>;
  inspect: ReturnType<typeof vi.fn>;
  exec: ReturnType<typeof vi.fn>;
  changes: ReturnType<typeof vi.fn>;
  infoArchive: ReturnType<typeof vi.fn>;
  getArchive: ReturnType<typeof vi.fn>;
  putArchive: ReturnType<typeof vi.fn>;
};

export function fakeContainer(
  id: string,
  { pid = 1000, gpu = true }: { pid?: number; gpu?: boolean } = {},
): FakeContainer {
  const container: FakeContainer = {
    id,
    logStreams: [],
    statsStreams: [],
    logs: vi.fn(async () => {
      const stream = new PassThrough();
      container.logStreams.push(stream);
      return stream;
    }),
    stats: vi.fn(async () => {
      const stream = new PassThrough();
      container.statsStreams.push(stream);
      return stream;
    }),
    inspect: vi.fn(async () => ({
      State: { Pid: pid },
      Mounts: [],
      Config: { User: '' },
      HostConfig: {
        DeviceRequests: gpu ? [{ Capabilities: [['gpu']] }] : [],
      },
    })),
    exec: vi.fn(),
    changes: vi.fn(async () => []),
    infoArchive: vi.fn(),
    getArchive: vi.fn(),
    putArchive: vi.fn(async () => undefined),
  };
  return container;
}

export type ContainerListing = {
  Id: string;
  State: string;
  Created: number;
  Labels: Record<string, string>;
};

export function opListing(
  id: string,
  opId: string,
  {
    state = 'running',
    created = 1,
    group,
  }: { state?: string; created?: number; group?: string } = {},
): ContainerListing {
  return {
    Id: id,
    State: state,
    Created: created,
    Labels: {
      'com.nosana.job': JOB,
      'com.nosana.op': opId,
      ...(group ? { 'com.nosana.group': group } : {}),
      'com.nosana.opIndex': '0',
    },
  };
}

/** A runtime stand-in: `listing` is what every listContainersByLabels returns. */
export function fakeDocker(containers: FakeContainer[] = []) {
  const byId = new Map(containers.map((c) => [c.id, c]));
  const state = { listing: [] as ContainerListing[] };
  const docker = {
    listContainersByLabels: vi.fn(async () => state.listing),
    getContainer: vi.fn((id: string) => {
      let container = byId.get(id);
      if (!container) {
        container = fakeContainer(id);
        byId.set(id, container);
      }
      return container;
    }),
  };
  return {
    docker,
    /** The same fake, typed as what the sidecar takes. */
    client: docker as unknown as ContainerRuntime,
    state,
  };
}
