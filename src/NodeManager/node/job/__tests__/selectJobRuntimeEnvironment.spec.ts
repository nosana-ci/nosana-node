import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  createVmImageResolver,
  QemuHypervisor,
  requiredHostTools,
  type VmSpec,
} from '@nosana/vm-orchestrator';

import { pkg } from '../../../../static/index.js';
import type { NodeRepository } from '../../../repository/NodeRepository.js';
import type { ResourceManager } from '../../resource/resourceManager.js';
import { ContainerJobRuntime } from '../ContainerJobRuntime.js';
import { VmJobRuntime } from '../VmJobRuntime.js';
import { selectJobRuntimeEnvironment, type VmHostSystem } from '../selectJobRuntimeEnvironment.js';

let goldenImage = 'https://images.example.com/golden-20261027.qcow2';

vi.mock('../../../configs/configs.js', () => ({
  configs: () => ({
    frp: {
      serverAddr: 'frp.example.com',
      serverPort: 7000,
      containerImage: 'frpc:1',
      nodeInternalHostName: 'nosana-node',
    },
    network: 'devnet',
    jobRuntime: { containerImage: 'nosana/job-runtime:1.2.3' },
    vm: { image: goldenImage },
  }),
}));

vi.mock('../../../sdk/index.js', () => ({
  getKit: () => ({ config: { solana: { rpcEndpoint: 'https://rpc.example.com' } } }),
  nodeAddress: () => 'node-xyz',
}));

vi.mock('../ContainerJobRuntime.js', () => ({ ContainerJobRuntime: vi.fn() }));
vi.mock('../VmJobRuntime.js', () => ({ VmJobRuntime: vi.fn() }));
const QEMU_TOOLS = ['qemu-system-x86_64', 'qemu-img', 'socat', 'genisoimage'];

vi.mock('@nosana/vm-orchestrator', () => ({
  QemuHypervisor: vi.fn(),
  createVmImageResolver: vi.fn(() => 'resolver'),
  VM_IMAGE_CACHE_DIR: 'nosana-vm-images',
  requiredHostTools: vi.fn(),
  qemuSupportsIommufd: vi.fn(),
  qemuSupportsSevSnp: vi.fn(),
  hostHasSevSnp: vi.fn((readText?: (file: string) => string) => {
    try {
      return readText?.('/sys/module/kvm_amd/parameters/sev_snp').trim() === 'Y';
    } catch {
      return false;
    }
  }),
  discoverUefiBios: vi.fn(),
  findVmHostAccessProblems: vi.fn(() => []),
  KVM_DEVICE: '/dev/kvm',
}));

describe('selectJobRuntimeEnvironment', () => {
  const deps = {
    containerOrchestration: { name: 'docker' } as unknown as ContainerOrchestrationInterface,
    repository: { name: 'repository' } as unknown as NodeRepository,
    resourceManager: {
      volumes: { resourceManagerImage: 'resource-manager:1' },
    } as unknown as ResourceManager,
    dataDir: '/mnt/md1/nosana',
  };
  const spec: VmSpec = {
    vcpus: 16,
    memoryMiB: 59392,
    gpus: ['0000:07:00.0'],
    diskMiB: 819200,
  };
  let system: VmHostSystem;
  let onPath: Set<string>;

  beforeEach(() => {
    vi.clearAllMocks();
    goldenImage = 'https://images.example.com/golden-20261027.qcow2';
    vi.mocked(requiredHostTools).mockReturnValue(QEMU_TOOLS);
    onPath = new Set(QEMU_TOOLS);
    system = {
      platform: 'linux',
      exists: (file) => file === '/dev/kvm',
      isOnPath: (binary) => onPath.has(binary),
      canPassGpus: () => true,
      hasSevSnp: () => true,
      canBootSevSnp: () => true,
      findUefiFirmware: () => '/usr/share/ovmf/OVMF.fd',
      readVmSpec: vi.fn(() => spec),
      findAccessProblems: vi.fn(() => []),
      makeVmWorkRoot: vi.fn((dataDir: string) => `${dataDir}/vms`),
    };
  });

  it('runs the runtime in a container by default', () => {
    const environment = selectJobRuntimeEnvironment({}, { ...deps, system });

    expect(environment).toBeInstanceOf(ContainerJobRuntime);
    expect(ContainerJobRuntime).toHaveBeenCalledWith(
      deps.containerOrchestration,
      deps.resourceManager,
    );
    expect(system.readVmSpec).not.toHaveBeenCalled();
  });

  it('runs a container node given GPU indices', () => {
    const environment = selectJobRuntimeEnvironment({ gpu: '0,1' }, { ...deps, system });
    expect(environment).toBeInstanceOf(ContainerJobRuntime);
  });

  it('refuses a container node given a PCI address in --gpu', () => {
    const create = () => selectJobRuntimeEnvironment({ gpu: '0,0000:81:00.0' }, deps);
    expect(create).toThrow('PCI addresses in --gpu need --vm');
    expect(ContainerJobRuntime).not.toHaveBeenCalled();
  });

  it('runs it in a VM with --vm, from the node’s spec, data dir and power limit', () => {
    const options = { vm: true, cores: 16, ram: 58, disk: 800, gpu: '0', gpuPowerLimit: 450 };

    const environment = selectJobRuntimeEnvironment(options, { ...deps, system });

    expect(environment).toBeInstanceOf(VmJobRuntime);
    expect(system.readVmSpec).toHaveBeenCalledWith(options);
    expect(system.makeVmWorkRoot).toHaveBeenCalledWith('/mnt/md1/nosana');
    expect(QemuHypervisor).toHaveBeenCalledWith({ workRoot: '/mnt/md1/nosana/vms' });
    expect(createVmImageResolver).toHaveBeenCalledWith({
      cacheDir: '/mnt/md1/nosana/vms/nosana-vm-images',
    });
    expect(VmJobRuntime).toHaveBeenCalledWith(
      {
        image: goldenImage,
        cacheDir: '/mnt/md1/nosana/vms/nosana-vm-images',
        workRoot: '/mnt/md1/nosana/vms',
        spec,
        gpuPowerLimitWatts: 450,
        runtimeImage: 'nosana/job-runtime:1.2.3',
        nodeAddress: 'node-xyz',
        network: 'devnet',
        rpc: 'https://rpc.example.com',
        frp: { serverAddr: 'frp.example.com', serverPort: 7000, containerImage: 'frpc:1' },
        resourceManagerImage: 'resource-manager:1',
        nodeVersion: pkg.version,
        getMinDiskSpaceGb: expect.any(Function),
      },
      {
        hypervisor: vi.mocked(QemuHypervisor).mock.instances[0],
        repository: deps.repository,
        resolveImage: 'resolver',
      },
    );
  });

  it('runs it in a confidential VM with --cvm, its user checked for that VM', () => {
    const confidentialSpec: VmSpec = { ...spec, confidential: true };

    const environment = selectJobRuntimeEnvironment({ vm: true, cvm: true }, { ...deps, system });

    expect(environment).toBeInstanceOf(VmJobRuntime);
    expect(VmJobRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ spec: confidentialSpec }),
      expect.anything(),
    );
    expect(system.findAccessProblems).toHaveBeenCalledWith(
      confidentialSpec,
      '/mnt/md1/nosana/vms',
    );
  });

  it('checks nothing of SEV-SNP for a plain --vm node', () => {
    system.hasSevSnp = vi.fn(() => false);
    system.canBootSevSnp = vi.fn(() => false);
    system.findUefiFirmware = vi.fn(() => undefined);

    expect(() => selectJobRuntimeEnvironment({ vm: true }, { ...deps, system })).not.toThrow();
    expect(system.hasSevSnp).not.toHaveBeenCalled();
    expect(system.canBootSevSnp).not.toHaveBeenCalled();
    expect(system.findUefiFirmware).not.toHaveBeenCalled();
  });

  describe('refuses --cvm on a host that cannot launch confidential VMs', () => {
    const create = () =>
      selectJobRuntimeEnvironment({ vm: true, cvm: true }, { ...deps, system });

    it('naming every gap', () => {
      system.hasSevSnp = () => false;
      system.findUefiFirmware = () => undefined;
      system.canBootSevSnp = () => false;
      expect(create).toThrow(
        '--cvm cannot launch confidential VMs on this host; it needs:\n' +
          '  - AMD SEV-SNP in the host kernel: enable it in the BIOS and in kvm_amd ' +
          '(sev_snp=Y)\n' +
          '  - OVMF firmware: install the ovmf package\n' +
          '  - QEMU 10.1 or newer: upgrade qemu-system-x86_64',
      );
      expect(QemuHypervisor).not.toHaveBeenCalled();
    });

    it('when only its QEMU is too old', () => {
      system.canBootSevSnp = () => false;
      expect(create).toThrow(/needs:\n {2}- QEMU 10\.1 or newer: upgrade qemu-system-x86_64$/);
    });
  });

  describe('refuses --vm on a host that cannot boot a VM', () => {
    const create = () => selectJobRuntimeEnvironment({ vm: true }, { ...deps, system });

    it('when it is not Linux', () => {
      system.platform = 'darwin';
      expect(create).toThrow('--vm needs a Linux host with KVM; this one is darwin');
    });

    it('without /dev/kvm', () => {
      system.exists = () => false;
      expect(create).toThrow('/dev/kvm is missing');
    });

    it('without GOLDEN_VM_IMAGE', () => {
      goldenImage = '';
      expect(create).toThrow('--vm needs GOLDEN_VM_IMAGE in .env');
    });

    it('naming every tool missing from PATH', () => {
      onPath.delete('socat');
      onPath.delete('genisoimage');
      expect(create).toThrow('--vm needs socat, genisoimage on PATH');
    });

    it('without a tool its spec needs, as numactl for a GPU on a NUMA node', () => {
      vi.mocked(requiredHostTools).mockReturnValue([...QEMU_TOOLS, 'numactl']);
      expect(create).toThrow('--vm needs numactl on PATH');
      expect(requiredHostTools).toHaveBeenCalledWith(spec);

      onPath.add('numactl');
      expect(create).not.toThrow();
    });

    it('with GPUs, when its QEMU has no iommufd (older than 9.0)', () => {
      system.canPassGpus = () => false;
      expect(create).toThrow('--vm needs QEMU 9.0 or newer to pass GPUs through');
    });

    it('but not a VM without GPUs on a QEMU without iommufd', () => {
      system.canPassGpus = vi.fn(() => false);
      system.readVmSpec = vi.fn(() => ({ ...spec, gpus: [] }));
      expect(create).not.toThrow();
      expect(system.canPassGpus).not.toHaveBeenCalled();
    });

    it('when its user cannot boot the VMs, naming every gap', () => {
      system.findAccessProblems = vi.fn(() => ['cannot open /dev/kvm', 'GPU busy']);
      expect(create).toThrow(
        '--vm cannot boot VMs as this user: prepare the host for it with `sudo nosana-node ' +
          'vm-setup --gpu <gpus>`, run the node as root, or fix:\n' +
          '  - cannot open /dev/kvm\n  - GPU busy',
      );
      expect(system.findAccessProblems).toHaveBeenCalledWith(spec, '/mnt/md1/nosana/vms');
    });

    it('builds nothing when it refuses', () => {
      system.exists = () => false;
      expect(create).toThrow();
      expect(QemuHypervisor).not.toHaveBeenCalled();
      expect(VmJobRuntime).not.toHaveBeenCalled();
    });
  });

  it('attaches container-safe startup VM capability metadata to docker, podman, and VM environments', () => {
    const dockerEnv = selectJobRuntimeEnvironment(
      {},
      {
        ...deps,
        system: {
          exists: (file) => file === '/.dockerenv' || file === '/sys/module/kvm_intel',
          readText: (file) => {
            if (file === '/proc/cpuinfo') return 'flags : fpu vmx\n';
            if (file === '/proc/sys/kernel/osrelease') return '6.8.0-45-generic\n';
            throw new Error(`ENOENT: ${file}`);
          },
          readDir: () => ['0', '1'],
        },
      },
    );
    expect(dockerEnv.agentMeta).toEqual({
      AGENT_META_IN_CONTAINER: 'true',
      AGENT_META_RUNTIME_MODE: 'docker',
      AGENT_META_CPU_VIRT: 'true',
      AGENT_META_KVM_MODULE: 'true',
      AGENT_META_IOMMU_ENABLED: 'true',
      AGENT_META_SEV_SNP: 'false',
      AGENT_META_KERNEL_VERSION: '6.8.0-45-generic',
      AGENT_META_VM_READY: 'true',
    });

    const podmanEnv = selectJobRuntimeEnvironment(
      {},
      {
        ...deps,
        containerOrchestration: { name: 'podman' } as unknown as ContainerOrchestrationInterface,
        system: {
          exists: (file) => file === '/run/.containerenv',
          readText: (file) => {
            if (file === '/proc/cpuinfo') return 'flags : fpu\n';
            if (file === '/proc/sys/kernel/osrelease') return '6.1.0-18-amd64\n';
            throw new Error(`ENOENT: ${file}`);
          },
          readDir: () => [],
        },
      },
    );
    expect(podmanEnv.agentMeta).toEqual({
      AGENT_META_IN_CONTAINER: 'true',
      AGENT_META_RUNTIME_MODE: 'podman',
      AGENT_META_CPU_VIRT: 'false',
      AGENT_META_KVM_MODULE: 'false',
      AGENT_META_IOMMU_ENABLED: 'false',
      AGENT_META_SEV_SNP: 'false',
      AGENT_META_KERNEL_VERSION: '6.1.0-18-amd64',
      AGENT_META_VM_READY: 'false',
    });

    const vmEnv = selectJobRuntimeEnvironment(
      { vm: true },
      {
        ...deps,
        system: {
          ...system,
          exists: (file) => file === '/dev/kvm' || file === '/sys/module/kvm_amd',
          readText: (file) => {
            if (file === '/proc/cpuinfo') return 'flags : svm\n';
            if (file === '/proc/sys/kernel/osrelease') return '6.11.0\n';
            if (file === '/sys/module/kvm_amd/parameters/sev_snp') return 'Y\n';
            throw new Error(`ENOENT: ${file}`);
          },
          readDir: () => ['0'],
        },
      },
    );
    expect(vmEnv.agentMeta).toEqual({
      AGENT_META_IN_CONTAINER: 'false',
      AGENT_META_RUNTIME_MODE: 'vm',
      AGENT_META_CPU_VIRT: 'true',
      AGENT_META_KVM_MODULE: 'true',
      AGENT_META_IOMMU_ENABLED: 'true',
      AGENT_META_SEV_SNP: 'true',
      AGENT_META_KERNEL_VERSION: '6.11.0',
      AGENT_META_VM_READY: 'true',
    });
  });
});
