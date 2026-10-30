import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { createVmImageResolver, QemuHypervisor } from '@nosana/vm-orchestrator';

import { pkg } from '../../../../static/index.js';
import type { VmHostConfig } from '../../../provider/vmHost/index.js';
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
vi.mock('@nosana/vm-orchestrator', () => ({
  QemuHypervisor: vi.fn(),
  createVmImageResolver: vi.fn(() => 'resolver'),
  VM_IMAGE_CACHE_DIR: 'nosana-vm-images',
  VM_HOST_TOOLS: ['qemu-system-x86_64', 'qemu-img', 'socat', 'genisoimage'],
  NUMA_TOOL: 'numactl',
}));

describe('selectJobRuntimeEnvironment', () => {
  const deps = {
    containerOrchestration: { name: 'docker' } as unknown as ContainerOrchestrationInterface,
    repository: { name: 'repository' } as unknown as NodeRepository,
    resourceManager: {
      volumes: { resourceManagerImage: 'resource-manager:1' },
    } as unknown as ResourceManager,
  };
  let host: VmHostConfig;
  let system: VmHostSystem;
  let onPath: Set<string>;

  beforeEach(() => {
    vi.clearAllMocks();
    goldenImage = 'https://images.example.com/golden-20261027.qcow2';
    host = {
      vfioGpus: ['0000:07:00.0'],
      uefiBios: '/usr/share/ovmf/OVMF.fd',
      workRoot: '/mnt/md1/vm',
      resources: { vcpus: 16, memoryMiB: 59392 },
      diskReserveMiB: 10240,
      diskCapacityMiB: 819200,
      vfioGpuNuma: {},
      numaNode: undefined,
      gpuPowerLimitWatts: 450,
    };
    onPath = new Set(['qemu-system-x86_64', 'qemu-img', 'socat', 'genisoimage']);
    system = {
      platform: 'linux',
      exists: (file) => file === '/dev/kvm',
      isOnPath: (binary) => onPath.has(binary),
      readVmHostConfig: vi.fn(() => host),
    };
  });

  it('runs the runtime in a container by default', () => {
    const environment = selectJobRuntimeEnvironment({}, { ...deps, system });

    expect(environment).toBeInstanceOf(ContainerJobRuntime);
    expect(ContainerJobRuntime).toHaveBeenCalledWith(
      deps.containerOrchestration,
      deps.repository,
      deps.resourceManager,
    );
    expect(system.readVmHostConfig).not.toHaveBeenCalled();
  });

  it('runs it in a VM with --vm, from the host config and the node’s', () => {
    const options = { vm: true, cores: 16, ram: 58, disk: 800, gpu: '0', gpuPowerLimit: 450 };

    const environment = selectJobRuntimeEnvironment(options, { ...deps, system });

    expect(environment).toBeInstanceOf(VmJobRuntime);
    expect(system.readVmHostConfig).toHaveBeenCalledWith(options);
    expect(QemuHypervisor).toHaveBeenCalledWith({
      workRoot: '/mnt/md1/vm',
      vfioGpus: ['0000:07:00.0'],
      uefiBios: '/usr/share/ovmf/OVMF.fd',
      diskReserveMiB: 10240,
      diskCapacityMiB: 819200,
      gpuNumaByBdf: {},
      numaNode: undefined,
    });
    expect(createVmImageResolver).toHaveBeenCalledWith({
      cacheDir: '/mnt/md1/vm/nosana-vm-images',
    });
    expect(VmJobRuntime).toHaveBeenCalledWith(
      {
        image: goldenImage,
        cacheDir: '/mnt/md1/vm/nosana-vm-images',
        workRoot: '/mnt/md1/vm',
        capacity: { vcpus: 16, memoryMiB: 59392 },
        gpuPowerLimitWatts: 450,
        runtimeImage: 'nosana/job-runtime:1.2.3',
        nodeAddress: 'node-xyz',
        network: 'devnet',
        rpc: 'https://rpc.example.com',
        frp: { serverAddr: 'frp.example.com', serverPort: 7000, containerImage: 'frpc:1' },
        resourceManagerImage: 'resource-manager:1',
        nodeVersion: pkg.version,
      },
      {
        hypervisor: vi.mocked(QemuHypervisor).mock.instances[0],
        repository: deps.repository,
        resolveImage: 'resolver',
      },
    );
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

    it('without numactl when its VMs are pinned to a NUMA node', () => {
      host.vfioGpuNuma = { '0000:07:00.0': 1 };
      expect(create).toThrow('--vm needs numactl on PATH');

      host.vfioGpuNuma = {};
      host.numaNode = 0;
      expect(create).toThrow('--vm needs numactl on PATH');

      onPath.add('numactl');
      expect(create).not.toThrow();
    });

    it('builds nothing when it refuses', () => {
      system.exists = () => false;
      expect(create).toThrow();
      expect(QemuHypervisor).not.toHaveBeenCalled();
      expect(VmJobRuntime).not.toHaveBeenCalled();
    });
  });
});
