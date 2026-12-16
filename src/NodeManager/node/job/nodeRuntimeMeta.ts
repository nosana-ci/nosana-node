import fs from 'fs';

/** Marker files created by Docker and Podman inside a container. */
const CONTAINER_MARKERS = ['/.dockerenv', '/run/.containerenv'] as const;

/** Benchmark agent metadata env var keys (`AGENT_META_*`). */
export const AGENT_META_KEYS = {
  inContainer: 'AGENT_META_IN_CONTAINER',
  runtimeMode: 'AGENT_META_RUNTIME_MODE',
} as const;

export type ContainerRuntimeName = 'docker' | 'podman';

export type NodeRuntimeMode = ContainerRuntimeName | 'vm' | 'cvm';

/**
 * Builds the `AGENT_META_*` benchmark env vars describing how this node is
 * configured (whether the node itself runs in a container and which job runtime
 * it uses).
 */
export function buildNodeRuntimeMeta(
  options: { vm?: boolean; cvm?: boolean; containerRuntime: ContainerRuntimeName },
  exists: (file: string) => boolean = fs.existsSync,
): Record<string, string> {
  const runtimeMode: NodeRuntimeMode = options.cvm
    ? 'cvm'
    : options.vm
      ? 'vm'
      : options.containerRuntime;
  const inContainer = CONTAINER_MARKERS.some((marker) => exists(marker));
  return {
    [AGENT_META_KEYS.inContainer]: String(inContainer),
    [AGENT_META_KEYS.runtimeMode]: runtimeMode,
  };
}
