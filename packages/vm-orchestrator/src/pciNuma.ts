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

/**
 * Distinct NUMA nodes the VM's GPUs sit on, sorted ascending. Empty when the VM has no GPUs
 * or none report a NUMA node (single-node host).
 */
export function readGpuNumaNodes(
  gpus: readonly string[],
  readNumaNode: PciNumaNodeReader = readPciNumaNode,
): number[] {
  const nodes = new Set<number>();
  for (const gpu of gpus) {
    const node = readNumaNode(gpu);
    if (node !== undefined) nodes.add(node);
  }
  return [...nodes].sort((a, b) => a - b);
}
