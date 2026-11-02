import { readFileSync } from 'fs';
import path from 'path';

import { SYSFS_PCI_ROOT } from './hostDevices.js';

/** Where sysfs lists PCI devices. */
const SYSFS_PCI_DEVICES = path.join(SYSFS_PCI_ROOT, 'devices');

/** Reads the NUMA node of a PCI device. Injectable for tests. */
export type PciNumaNodeReader = (bdf: string) => number | undefined;

/**
 * The NUMA node a PCI device is on, from sysfs; undefined on a single-node host (-1) or one
 * that does not say.
 */
export function readPciNumaNode(bdf: string, devicesDir = SYSFS_PCI_DEVICES): number | undefined {
  try {
    const node = Number(readFileSync(`${devicesDir}/${bdf}/numa_node`, 'utf8').trim());
    return Number.isInteger(node) && node >= 0 ? node : undefined;
  } catch {
    return undefined;
  }
}
