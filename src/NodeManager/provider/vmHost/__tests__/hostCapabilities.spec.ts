import { describe, expect, it } from 'vitest';

import {
  AGENT_META_KEYS,
  KERNEL_VERSION_UNKNOWN,
  kernelAtLeast,
  readVmHostCapabilities,
  vmHostCapabilitiesToAgentMeta,
  type VmHostProbeSystem,
} from '../hostCapabilities.js';

function fakeSystem(overrides: {
  files?: string[];
  texts?: Record<string, string>;
  dirs?: Record<string, string[]>;
}): VmHostProbeSystem {
  const files = new Set(overrides.files ?? []);
  const texts = overrides.texts ?? {};
  const dirs = overrides.dirs ?? {};
  return {
    exists: (file) => files.has(file),
    readText: (file) => {
      if (!(file in texts)) throw new Error(`ENOENT: ${file}`);
      return texts[file];
    },
    readDir: (dir) => {
      if (!(dir in dirs)) throw new Error(`ENOENT: ${dir}`);
      return dirs[dir];
    },
  };
}

describe('kernelAtLeast', () => {
  it.each([
    ['6.6.0', true],
    ['6.8.0-45-generic', true],
    ['7.0.0', true],
    ['6.1.0-18-amd64', false],
    ['5.15.0-100-generic', false],
    ['not-a-version', false],
  ])('checks %s >= 6.6 -> %s', (release, expected) => {
    expect(kernelAtLeast(release, 6, 6)).toBe(expected);
  });
});

describe('readVmHostCapabilities', () => {
  it('marks a host VM-ready when CPU virt, KVM module, IOMMU, and kernel 6.6+ are present', () => {
    const capabilities = readVmHostCapabilities(
      { containerRuntime: 'docker' },
      fakeSystem({
        files: ['/.dockerenv', '/sys/module/kvm_amd'],
        texts: {
          '/proc/cpuinfo': 'processor\t: 0\nflags\t\t: fpu vme svm avx2\n',
          '/proc/sys/kernel/osrelease': '6.8.0-45-generic\n',
          '/sys/module/kvm_amd/parameters/sev_snp': 'Y\n',
        },
        dirs: { '/sys/kernel/iommu_groups': ['0', '1'] },
      }),
    );

    expect(capabilities).toEqual({
      inContainer: true,
      runtimeMode: 'docker',
      cpuVirt: true,
      kvmModule: true,
      iommuEnabled: true,
      sevSnp: true,
      kernelVersion: '6.8.0-45-generic',
      vmReady: true,
    });
  });

  it('marks vmReady false when kernel is below 6.6 or IOMMU/KVM is absent', () => {
    const oldKernel = readVmHostCapabilities(
      { containerRuntime: 'podman' },
      fakeSystem({
        files: ['/run/.containerenv', '/sys/module/kvm_intel'],
        texts: {
          '/proc/cpuinfo': 'flags : vmx\n',
          '/proc/sys/kernel/osrelease': '6.1.0-18-amd64\n',
        },
        dirs: { '/sys/kernel/iommu_groups': ['0'] },
      }),
    );
    expect(oldKernel.vmReady).toBe(false);
    expect(oldKernel.inContainer).toBe(true);
    expect(oldKernel.runtimeMode).toBe('podman');

    const noIommu = readVmHostCapabilities(
      { containerRuntime: 'docker' },
      fakeSystem({
        files: ['/sys/module/kvm_intel'],
        texts: {
          '/proc/cpuinfo': 'flags : vmx\n',
          '/proc/sys/kernel/osrelease': '6.8.0\n',
        },
        dirs: { '/sys/kernel/iommu_groups': [] },
      }),
    );
    expect(noIommu.iommuEnabled).toBe(false);
    expect(noIommu.vmReady).toBe(false);
  });

  it('handles missing /proc and /sys files without throwing', () => {
    const capabilities = readVmHostCapabilities(
      { vm: true, cvm: true, containerRuntime: 'docker' },
      fakeSystem({}),
    );

    expect(capabilities).toEqual({
      inContainer: false,
      runtimeMode: 'cvm',
      cpuVirt: false,
      kvmModule: false,
      iommuEnabled: false,
      sevSnp: false,
      kernelVersion: undefined,
      vmReady: false,
    });
  });

  it('records vm and cvm runtime modes', () => {
    const stub = fakeSystem({});
    expect(readVmHostCapabilities({ vm: true, containerRuntime: 'docker' }, stub).runtimeMode).toBe(
      'vm',
    );
    expect(
      readVmHostCapabilities({ vm: true, cvm: true, containerRuntime: 'docker' }, stub).runtimeMode,
    ).toBe('cvm');
  });
});

describe('vmHostCapabilitiesToAgentMeta', () => {
  it('formats all capabilities into AGENT_META_* env vars', () => {
    expect(
      vmHostCapabilitiesToAgentMeta({
        inContainer: true,
        runtimeMode: 'podman',
        cpuVirt: true,
        kvmModule: true,
        iommuEnabled: true,
        sevSnp: false,
        kernelVersion: '6.8.0-45-generic',
        vmReady: true,
      }),
    ).toEqual({
      [AGENT_META_KEYS.inContainer]: 'true',
      [AGENT_META_KEYS.runtimeMode]: 'podman',
      [AGENT_META_KEYS.cpuVirt]: 'true',
      [AGENT_META_KEYS.kvmModule]: 'true',
      [AGENT_META_KEYS.iommuEnabled]: 'true',
      [AGENT_META_KEYS.sevSnp]: 'false',
      [AGENT_META_KEYS.kernelVersion]: '6.8.0-45-generic',
      [AGENT_META_KEYS.vmReady]: 'true',
    });
  });

  it('uses "unknown" when kernel version cannot be read', () => {
    const meta = vmHostCapabilitiesToAgentMeta({
      inContainer: false,
      runtimeMode: 'docker',
      cpuVirt: false,
      kvmModule: false,
      iommuEnabled: false,
      sevSnp: false,
      kernelVersion: undefined,
      vmReady: false,
    });
    expect(meta[AGENT_META_KEYS.kernelVersion]).toBe(KERNEL_VERSION_UNKNOWN);
  });
});
