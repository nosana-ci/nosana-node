import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  assertNotTmpfs,
  detectHostGpus,
  detectVfioGpus,
  detectVmCapacity,
  discoverUefiBios,
  readPciNumaNode,
  resolveGpuPassthrough,
  readVmHostConfig,
  type HostGpu,
} from '../vmHostConfig.js';

/**
 * Build a fake sysfs PCI tree: a vfio-pci driver dir whose entries are symlink
 * stand-ins (plain files named by BDF, plus the usual non-BDF control files),
 * and a devices dir exposing each given device's PCI `class`.
 */
function buildSysfs(root: string, devices: Record<string, string>): string {
  const driverDir = path.join(root, 'drivers', 'vfio-pci');
  fs.mkdirSync(driverDir, { recursive: true });
  // Real driver dirs carry these control files alongside the BDF symlinks.
  for (const control of ['bind', 'unbind', 'new_id', 'remove_id', 'uevent']) {
    fs.writeFileSync(path.join(driverDir, control), '');
  }
  for (const [bdf, cls] of Object.entries(devices)) {
    fs.writeFileSync(path.join(driverDir, bdf), '');
    const devDir = path.join(root, 'devices', bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'class'), `${cls}\n`);
  }
  return root;
}

const roots: string[] = [];
function sysfs(devices: Record<string, string>): string {
  const root = buildSysfs(
    fs.mkdtempSync(path.join(os.tmpdir(), 'nos-sysfs-')),
    devices,
  );
  roots.push(root);
  return root;
}

interface FakePciDevice {
  bdf: string;
  /** PCI vendor id; defaults to NVIDIA (0x10de). */
  vendor?: string;
  /** PCI class; defaults to a VGA controller (0x030000). */
  cls?: string;
  numa?: number;
  /** Whether the device is bound to vfio-pci. */
  vfio?: boolean;
}

/** Build a fake PCI sysfs tree with full control of vendor/class/numa/driver. */
function pciSysfs(devices: FakePciDevice[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nos-sysfs-'));
  roots.push(root);
  const driverDir = path.join(root, 'drivers', 'vfio-pci');
  fs.mkdirSync(driverDir, { recursive: true });
  for (const d of devices) {
    const devDir = path.join(root, 'devices', d.bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'vendor'), `${d.vendor ?? '0x10de'}\n`);
    fs.writeFileSync(path.join(devDir, 'class'), `${d.cls ?? '0x030000'}\n`);
    if (d.numa !== undefined) {
      fs.writeFileSync(path.join(devDir, 'numa_node'), `${d.numa}\n`);
    }
    if (d.vfio) fs.writeFileSync(path.join(driverDir, d.bdf), '');
  }
  return root;
}

const MANAGED_ENV = [
  'VM_VFIO_GPUS',
  'VM_HOST_RESERVE_CPUS',
  'VM_HOST_RESERVE_MEMORY',
  'VM_HOST_RESERVE_DISK',
  'VM_NODE_CPUS',
  'VM_NODE_MEMORY',
  'VM_NODE_DISK',
  'VM_NUMA_NODE',
  'VM_GPU_POWER_LIMIT',
  'VM_WORK_ROOT',
] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of MANAGED_ENV) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});
afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.length = 0;
  for (const key of MANAGED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('detectVfioGpus', () => {
  it('returns display/3D controllers bound to vfio-pci', () => {
    const root = sysfs({
      '0000:01:00.0': '0x030000', // VGA controller
      '0000:02:00.0': '0x030200', // 3D controller
    });
    expect(detectVfioGpus(root)).toEqual(['0000:01:00.0', '0000:02:00.0']);
  });

  it('skips non-GPU devices bound to vfio-pci', () => {
    const root = sysfs({
      '0000:01:00.0': '0x030000', // GPU
      '0000:03:00.0': '0x020000', // network controller — not a GPU
      '0000:01:00.1': '0x040300', // GPU audio function — not a display class
    });
    expect(detectVfioGpus(root)).toEqual(['0000:01:00.0']);
  });

  it('returns [] when the vfio-pci driver dir is absent', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nos-sysfs-'));
    roots.push(root);
    expect(detectVfioGpus(root)).toEqual([]);
  });
});

/** Write a file with the given contents in a fresh temp dir; returns its path. */
function tmpFile(name: string, contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nos-vmhost-'));
  roots.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  return file;
}

describe('discoverUefiBios', () => {
  it('returns the first candidate that exists on disk', () => {
    const present = tmpFile('OVMF.fd', '');
    expect(discoverUefiBios(['/nope/OVMF.fd', present])).toBe(present);
  });

  it('returns undefined when no candidate exists', () => {
    expect(discoverUefiBios(['/nope/a.fd', '/nope/b.fd'])).toBeUndefined();
  });
});

describe('assertNotTmpfs', () => {
  const mounts = [
    'overlay / overlay rw,relatime 0 0',
    'tmpfs /scratch tmpfs rw,nosuid,nodev 0 0',
    '/dev/md1 /mnt/md1 ext4 rw,relatime 0 0',
    'tmpfs /mnt/md1/scratch tmpfs rw 0 0',
    '/dev/sdb1 /mnt/with\\040space xfs rw 0 0',
  ].join('\n');

  it('refuses a work root on a tmpfs, by the longest mount point holding it', () => {
    const table = tmpFile('mounts', mounts);
    expect(() => assertNotTmpfs('/scratch', table, 'linux')).toThrow(/is on a tmpfs \(\/scratch\)/);
    expect(() => assertNotTmpfs('/scratch/nosana/vms', table, 'linux')).toThrow(/VM_WORK_ROOT/);
    expect(() => assertNotTmpfs('/mnt/md1/scratch/vms', table, 'linux')).toThrow(/tmpfs/);
  });

  it('accepts a work root on disk', () => {
    const table = tmpFile('mounts', mounts);
    expect(() => assertNotTmpfs('/mnt/md1/vms', table, 'linux')).not.toThrow();
    expect(() => assertNotTmpfs('/scratchfoo', table, 'linux')).not.toThrow();
    expect(() => assertNotTmpfs('/var/lib/nosana', table, 'linux')).not.toThrow();
    expect(() => assertNotTmpfs('/mnt/with space/vms', table, 'linux')).not.toThrow();
  });

  it('takes the last mount of a mount point (an over-mount)', () => {
    const table = tmpFile('mounts', `${mounts}\n/dev/sdc1 /scratch ext4 rw 0 0`);
    expect(() => assertNotTmpfs('/scratch/vms', table, 'linux')).not.toThrow();
  });

  it('checks nothing off Linux or without a mount table', () => {
    const table = tmpFile('mounts', mounts);
    expect(() => assertNotTmpfs('/scratch', table, 'darwin')).not.toThrow();
    expect(() => assertNotTmpfs('/scratch', '/nonexistent/mounts', 'linux')).not.toThrow();
  });
});

describe('readVmHostConfig', () => {
  // The repo dir: on disk wherever the tests run, unlike a tmpfs /tmp.
  beforeEach(() => {
    process.env.VM_WORK_ROOT = process.cwd();
  });

  it('takes the work root from VM_WORK_ROOT, else the OS tmpdir', () => {
    expect(readVmHostConfig().workRoot).toBe(process.cwd());
    delete process.env.VM_WORK_ROOT;
    const tmpdir = vi.spyOn(os, 'tmpdir').mockReturnValue(process.cwd());
    try {
      expect(readVmHostConfig().workRoot).toBe(process.cwd());
      expect(tmpdir).toHaveBeenCalled();
    } finally {
      tmpdir.mockRestore();
    }
  });

  it('VM_VFIO_GPUS overrides detection', () => {
    process.env.VM_VFIO_GPUS = '0000:0a:00.0, 0000:0b:00.0';
    expect(readVmHostConfig().vfioGpus).toEqual([
      '0000:0a:00.0',
      '0000:0b:00.0',
    ]);
  });

  it('an empty VM_VFIO_GPUS disables passthrough (does not auto-detect)', () => {
    process.env.VM_VFIO_GPUS = '';
    expect(readVmHostConfig().vfioGpus).toEqual([]);
  });

  it('parses the disk reserve and node disk budget as MiB sizes', () => {
    process.env.VM_HOST_RESERVE_DISK = '20G';
    process.env.VM_NODE_DISK = '500G';
    const cfg = readVmHostConfig();
    expect(cfg.diskReserveMiB).toBe(20480);
    expect(cfg.diskCapacityMiB).toBe(512000);
  });

  it('leaves disk reserve/budget undefined when unset (hypervisor defaults apply)', () => {
    const cfg = readVmHostConfig();
    expect(cfg.diskReserveMiB).toBeUndefined();
    expect(cfg.diskCapacityMiB).toBeUndefined();
  });

  it('takes the node budget from CLI opts (--cores/--ram/--disk, GiB)', () => {
    process.env.VM_NODE_DISK = '500G'; // CLI --disk wins over env
    const cfg = readVmHostConfig({ cores: 6, ram: 32, disk: 800 });
    expect(cfg.resources).toEqual({ vcpus: 6, memoryMiB: 32 * 1024 });
    expect(cfg.diskCapacityMiB).toBe(800 * 1024);
  });

  it('takes the GPU power limit from --gpu-power-limit, then VM_GPU_POWER_LIMIT', () => {
    expect(readVmHostConfig().gpuPowerLimitWatts).toBeUndefined();
    process.env.VM_GPU_POWER_LIMIT = '500';
    expect(readVmHostConfig().gpuPowerLimitWatts).toBe(500);
    expect(readVmHostConfig({ gpuPowerLimit: 450 }).gpuPowerLimitWatts).toBe(450);
  });

  it('surfaces VM_NUMA_NODE', () => {
    process.env.VM_NUMA_NODE = '0';
    expect(readVmHostConfig().numaNode).toBe(0);
  });

  it('leaves NUMA node unset by default and exposes an empty GPU NUMA map', () => {
    const cfg = readVmHostConfig();
    expect(cfg.numaNode).toBeUndefined();
    expect(cfg.vfioGpuNuma).toEqual({});
  });
});

describe('readPciNumaNode', () => {
  function deviceWithNuma(bdf: string, numa: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nos-sysfs-'));
    roots.push(root);
    const devDir = path.join(root, 'devices', bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'numa_node'), `${numa}\n`);
    return root;
  }

  it('reads the device NUMA node from sysfs', () => {
    const root = deviceWithNuma('0000:07:00.0', '1');
    expect(readPciNumaNode('0000:07:00.0', root)).toBe(1);
  });

  it('treats -1 (no NUMA / single node) as undefined', () => {
    const root = deviceWithNuma('0000:07:00.0', '-1');
    expect(readPciNumaNode('0000:07:00.0', root)).toBeUndefined();
  });

  it('returns undefined when the device has no numa_node file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nos-sysfs-'));
    roots.push(root);
    expect(readPciNumaNode('0000:07:00.0', root)).toBeUndefined();
  });
});

describe('detectVmCapacity', () => {
  // Assert the buffer formula against the host the test runs on, rather than
  // baking in magic numbers, so it holds on any CI machine.
  const totalCpus = os.cpus().length;
  const totalMiB = Math.floor(os.totalmem() / (1024 * 1024));

  it('reserves a host buffer from total capacity by default', () => {
    const { vcpus, memoryMiB } = detectVmCapacity();
    expect(vcpus).toBe(Math.max(1, totalCpus - 1));
    const reserve = Math.max(2048, Math.floor(totalMiB * 0.1));
    expect(memoryMiB).toBe(Math.max(512, totalMiB - reserve));
    // Always leaves something for the host (unless the host is truly tiny).
    expect(vcpus).toBeLessThanOrEqual(totalCpus);
    expect(memoryMiB).toBeLessThan(totalMiB);
  });

  it('honours VM_HOST_RESERVE_CPUS, including 0 (give the host nothing)', () => {
    process.env.VM_HOST_RESERVE_CPUS = '0';
    expect(detectVmCapacity().vcpus).toBe(totalCpus);
  });

  it('honours VM_HOST_RESERVE_MEMORY as a size string', () => {
    process.env.VM_HOST_RESERVE_MEMORY = '1G';
    expect(detectVmCapacity().memoryMiB).toBe(Math.max(512, totalMiB - 1024));
  });

  it('never drops below the 1 vCPU / 512 MiB floor', () => {
    process.env.VM_HOST_RESERVE_CPUS = String(totalCpus + 10);
    process.env.VM_HOST_RESERVE_MEMORY = `${totalMiB + 4096}M`;
    expect(detectVmCapacity()).toEqual({ vcpus: 1, memoryMiB: 512 });
  });

  it('uses an explicit VM_NODE_CPUS/VM_NODE_MEMORY budget verbatim', () => {
    // Several nodes split one host by each pinning a slice — the explicit
    // budget is used as-is, with no host reserve subtracted.
    process.env.VM_NODE_CPUS = '8';
    process.env.VM_NODE_MEMORY = '32G';
    expect(detectVmCapacity()).toEqual({ vcpus: 8, memoryMiB: 32768 });
  });

  it('ignores the host reserve when an explicit node budget is set', () => {
    process.env.VM_NODE_CPUS = '4';
    process.env.VM_HOST_RESERVE_CPUS = '2';
    expect(detectVmCapacity().vcpus).toBe(4);
  });

  it('takes --cores/--ram (GiB) from CLI opts over env and auto-detect', () => {
    process.env.VM_NODE_CPUS = '4'; // CLI wins over env
    expect(detectVmCapacity({ cores: 6, ram: 32 })).toEqual({
      vcpus: 6,
      memoryMiB: 32 * 1024,
    });
  });
});

describe('detectHostGpus', () => {
  it('uses nvidia-smi for the authoritative index↔BDF, enriched from sysfs', () => {
    // nvidia-smi reports an 8-digit domain + an order that need not match BDF
    // sort; we honour its index, and normalise the BDF to sysfs form.
    const nvidiaSmi = () =>
      '1, 00000000:81:00.0\n0, 00000000:07:00.0\n';
    const root = pciSysfs([
      { bdf: '0000:07:00.0', numa: 0, vfio: true },
      { bdf: '0000:81:00.0', numa: 1, vfio: true },
    ]);
    expect(detectHostGpus({ root, nvidiaSmi })).toEqual([
      { index: 0, bdf: '0000:07:00.0', numaNode: 0, vfio: true },
      { index: 1, bdf: '0000:81:00.0', numaNode: 1, vfio: true },
    ]);
  });

  it('falls back to a PCI-bus-order scan when nvidia-smi is unavailable', () => {
    const root = pciSysfs([
      { bdf: '0000:81:00.0', numa: 1, vfio: true }, // out of order on purpose
      { bdf: '0000:07:00.0', numa: 0, vfio: true },
      { bdf: '0000:08:00.0', numa: 0, vfio: false },
    ]);
    expect(detectHostGpus({ root, nvidiaSmi: () => undefined })).toEqual([
      { index: 0, bdf: '0000:07:00.0', numaNode: 0, vfio: true },
      { index: 1, bdf: '0000:08:00.0', numaNode: 0, vfio: false },
      { index: 2, bdf: '0000:81:00.0', numaNode: 1, vfio: true },
    ]);
  });

  it('the PCI fallback skips non-NVIDIA devices and non-display classes', () => {
    const root = pciSysfs([
      { bdf: '0000:07:00.0' }, // NVIDIA GPU (defaults)
      { bdf: '0000:07:00.1', cls: '0x040300' }, // NVIDIA HDMI audio — not a GPU
      { bdf: '0000:09:00.0', vendor: '0x8086' }, // Intel — not NVIDIA
    ]);
    expect(
      detectHostGpus({ root, nvidiaSmi: () => undefined }).map((g) => g.bdf),
    ).toEqual(['0000:07:00.0']);
  });

  it('returns [] when neither nvidia-smi nor PCI sysfs yields GPUs', () => {
    expect(
      detectHostGpus({ root: '/no/such/sysfs', nvidiaSmi: () => undefined }),
    ).toEqual([]);
  });
});

describe('resolveGpuPassthrough', () => {
  const gpus: HostGpu[] = [
    { index: 0, bdf: '0000:07:00.0', numaNode: 0, vfio: true },
    { index: 1, bdf: '0000:08:00.0', numaNode: 0, vfio: false },
    { index: 2, bdf: '0000:81:00.0', numaNode: 1, vfio: true },
  ];

  it("'all' returns every vfio-bound GPU", () => {
    expect(resolveGpuPassthrough('all', gpus)).toEqual([
      '0000:07:00.0',
      '0000:81:00.0',
    ]);
  });

  it('undefined (default) behaves like all', () => {
    expect(resolveGpuPassthrough(undefined, gpus)).toEqual([
      '0000:07:00.0',
      '0000:81:00.0',
    ]);
  });

  it('resolves an NVIDIA index list to vfio BDFs', () => {
    expect(resolveGpuPassthrough('2,0', gpus)).toEqual([
      '0000:81:00.0',
      '0000:07:00.0',
    ]);
  });

  it('skips an index that is not bound to vfio-pci', () => {
    expect(resolveGpuPassthrough('1', gpus)).toEqual([]);
  });

  it('skips an out-of-range index', () => {
    expect(resolveGpuPassthrough('0,9', gpus)).toEqual(['0000:07:00.0']);
  });
});
