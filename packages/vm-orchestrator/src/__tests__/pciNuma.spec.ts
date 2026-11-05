import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { readPciNumaNode } from '../pciNuma.js';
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
