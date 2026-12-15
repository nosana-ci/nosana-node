import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { readGpuNumaNodes, readPciNumaNode } from '../pciNuma.js';
import { tempRoot } from './hypervisorHarness.js';

/** A sysfs devices dir with one device whose numa_node reads `numa`. */
async function deviceWithNuma(bdf: string, numa: string): Promise<string> {
  const devicesDir = await tempRoot('sysfs-');
  await fs.mkdir(path.join(devicesDir, bdf));
  await fs.writeFile(path.join(devicesDir, bdf, 'numa_node'), `${numa}\n`);
  return devicesDir;
}

describe('readPciNumaNode', () => {
  it('reads the device NUMA node from sysfs', async () => {
    const devicesDir = await deviceWithNuma('0000:07:00.0', '1');
    expect(readPciNumaNode('0000:07:00.0', devicesDir)).toBe(1);
  });

  it('treats -1 (no NUMA / single node) as undefined', async () => {
    const devicesDir = await deviceWithNuma('0000:07:00.0', '-1');
    expect(readPciNumaNode('0000:07:00.0', devicesDir)).toBeUndefined();
  });

  it('returns undefined when the device has no numa_node file', async () => {
    expect(readPciNumaNode('0000:07:00.0', await tempRoot('sysfs-'))).toBeUndefined();
  });
});

describe('readGpuNumaNodes', () => {
  it('returns an empty list without calling the reader when there are no GPUs', () => {
    let called = false;
    const result = readGpuNumaNodes([], () => {
      called = true;
      return 0;
    });
    expect(result).toEqual([]);
    expect(called).toBe(false);
  });

  it('deduplicates, ignores undefined, and sorts NUMA nodes ascending', () => {
    const map: Record<string, number | undefined> = {
      '0000:84:00.0': 1,
      '0000:06:00.0': 0,
      '0000:85:00.0': 1,
      '0000:ff:00.0': undefined,
      '0000:07:00.0': 0,
    };
    expect(readGpuNumaNodes(Object.keys(map), (bdf) => map[bdf])).toEqual([0, 1]);
  });
});
