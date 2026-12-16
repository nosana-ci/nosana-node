import { describe, expect, it } from 'vitest';

import { AGENT_META_KEYS, buildNodeRuntimeMeta } from '../nodeRuntimeMeta.js';

describe('buildNodeRuntimeMeta', () => {
  it('reports docker or podman mode and native vs container launch', () => {
    expect(buildNodeRuntimeMeta({ containerRuntime: 'docker' }, () => false)).toEqual({
      [AGENT_META_KEYS.inContainer]: 'false',
      [AGENT_META_KEYS.runtimeMode]: 'docker',
    });

    expect(
      buildNodeRuntimeMeta({ containerRuntime: 'docker' }, (file) => file === '/.dockerenv'),
    ).toEqual({
      [AGENT_META_KEYS.inContainer]: 'true',
      [AGENT_META_KEYS.runtimeMode]: 'docker',
    });

    expect(
      buildNodeRuntimeMeta({ containerRuntime: 'podman' }, (file) => file === '/run/.containerenv'),
    ).toEqual({
      [AGENT_META_KEYS.inContainer]: 'true',
      [AGENT_META_KEYS.runtimeMode]: 'podman',
    });
  });

  it('reports vm and cvm runtime modes', () => {
    expect(buildNodeRuntimeMeta({ vm: true, containerRuntime: 'docker' }, () => false)).toEqual({
      [AGENT_META_KEYS.inContainer]: 'false',
      [AGENT_META_KEYS.runtimeMode]: 'vm',
    });

    expect(
      buildNodeRuntimeMeta({ vm: true, cvm: true, containerRuntime: 'podman' }, () => true),
    ).toEqual({
      [AGENT_META_KEYS.inContainer]: 'true',
      [AGENT_META_KEYS.runtimeMode]: 'cvm',
    });
  });
});
