import { describe, expect, it } from 'vitest';

import {
  AGENT_META_KEYS,
  QEMU_VERSION_NONE,
  readVmHostCapabilities,
  vmHostCapabilitiesToAgentMeta,
} from '../hostCapabilities.js';

describe('readVmHostCapabilities', () => {
  it('reads KVM presence, QEMU version, and docker/podman runtime mode', () => {
    const files = new Set(['/dev/kvm']);
    const capabilities = readVmHostCapabilities(
      { containerRuntime: 'docker' },
      {
        exists: (file) => files.has(file),
        readQemuVersion: () => '10.2.0',
      },
    );

    expect(capabilities).toEqual({
      kvmDevice: true,
      qemuVersion: '10.2.0',
      inContainer: false,
      runtimeMode: 'docker',
    });

    expect(
      readVmHostCapabilities(
        { containerRuntime: 'podman' },
        { exists: () => false, readQemuVersion: () => undefined },
      ).runtimeMode,
    ).toBe('podman');
  });

  it('detects Docker and Podman container markers and absent KVM/QEMU', () => {
    for (const marker of ['/.dockerenv', '/run/.containerenv']) {
      const files = new Set([marker]);
      const capabilities = readVmHostCapabilities(
        { containerRuntime: 'podman' },
        {
          exists: (file) => files.has(file),
          readQemuVersion: () => undefined,
        },
      );

      expect(capabilities).toEqual({
        kvmDevice: false,
        qemuVersion: undefined,
        inContainer: true,
        runtimeMode: 'podman',
      });
    }
  });

  it('records vm and cvm runtime modes', () => {
    const stub = { exists: () => false, readQemuVersion: () => undefined };
    expect(readVmHostCapabilities({ vm: true, containerRuntime: 'docker' }, stub).runtimeMode).toBe(
      'vm',
    );
    expect(
      readVmHostCapabilities({ vm: true, cvm: true, containerRuntime: 'docker' }, stub).runtimeMode,
    ).toBe('cvm');
    expect(
      readVmHostCapabilities({ cvm: true, containerRuntime: 'podman' }, stub).runtimeMode,
    ).toBe('cvm');
  });
});

describe('vmHostCapabilitiesToAgentMeta', () => {
  it('formats capabilities into AGENT_META_* env vars', () => {
    expect(
      vmHostCapabilitiesToAgentMeta({
        kvmDevice: true,
        qemuVersion: '10.2.0',
        inContainer: false,
        runtimeMode: 'vm',
      }),
    ).toEqual({
      [AGENT_META_KEYS.kvmDevice]: 'true',
      [AGENT_META_KEYS.qemuVersion]: '10.2.0',
      [AGENT_META_KEYS.inContainer]: 'false',
      [AGENT_META_KEYS.runtimeMode]: 'vm',
    });
  });

  it('uses "none" when no QEMU version is installed', () => {
    expect(
      vmHostCapabilitiesToAgentMeta({
        kvmDevice: false,
        qemuVersion: undefined,
        inContainer: true,
        runtimeMode: 'podman',
      }),
    ).toEqual({
      [AGENT_META_KEYS.kvmDevice]: 'false',
      [AGENT_META_KEYS.qemuVersion]: QEMU_VERSION_NONE,
      [AGENT_META_KEYS.inContainer]: 'true',
      [AGENT_META_KEYS.runtimeMode]: 'podman',
    });
  });
});
