import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = { inContainer: true };
vi.mock('fs', async (original) => ({
  ...(await original<typeof import('fs')>()),
  existsSync: (path: string) =>
    env.inContainer && (path === '/.dockerenv' || path === '/run/.containerenv'),
}));

const { DockerContainerOrchestration } = await import('../index.js');

/**
 * A bind source must be a path where the daemon runs, so the node and the
 * sidecar map their own paths through the mounts of the container they run in.
 */

// The node container as nosana.com/start.sh runs it in nosana/podman, as the
// Docker-compatible API reports it.
const NODE_MOUNTS = [
  { Source: '/podman.sock', Destination: '/root/.nosana/podman/podman.sock' },
  { Source: '/root/.nosana', Destination: '/root/.nosana/' },
];

function makeSubject(
  self: { Mounts: { Source: string; Destination: string }[] } | undefined,
  running: { Mounts: { Source: string; Destination: string }[] }[] = [],
) {
  const orchestration = new DockerContainerOrchestration(
    '/tmp/does-not-connect.sock',
    'all',
  );
  orchestration.docker = {
    getContainer: vi.fn(() => ({
      inspect: async () => {
        if (!self) throw new Error('no such container');
        return self;
      },
    })),
    listContainers: vi.fn(async () => running),
  } as unknown as typeof orchestration.docker;
  return orchestration;
}

describe('resolveHostPath', () => {
  beforeEach(() => {
    env.inContainer = true;
  });

  it('maps a path through its own container, found by hostname', async () => {
    const orchestration = makeSubject({ Mounts: NODE_MOUNTS });

    await expect(
      orchestration.resolveHostPath('/root/.nosana/podman/podman.sock'),
    ).resolves.toBe('/podman.sock');
    // Under a destination reported with a trailing slash.
    await expect(
      orchestration.resolveHostPath('/root/.nosana/jobs/job-1'),
    ).resolves.toBe('/root/.nosana/jobs/job-1');
  });

  it('takes the most specific of nested mounts, whatever their order', async () => {
    const orchestration = makeSubject({ Mounts: [...NODE_MOUNTS].reverse() });

    await expect(
      orchestration.resolveHostPath('/root/.nosana/podman/podman.sock'),
    ).resolves.toBe('/podman.sock');
  });

  it('finds its container among the running ones when the hostname is shared', async () => {
    // nosana/podman's utsns="host": the hostname is the podman container's.
    const orchestration = makeSubject(undefined, [
      { Mounts: [{ Source: '/var/lib/containers/storage/volumes/logs/_data', Destination: '/data' }] },
      { Mounts: NODE_MOUNTS },
    ]);

    await expect(
      orchestration.resolveHostPath('/root/.nosana/podman/podman.sock'),
    ).resolves.toBe('/podman.sock');
  });

  it('maps the sidecar socket the same way, whichever sidecar is ours', async () => {
    const sidecar = {
      Mounts: [{ Source: '/podman.sock', Destination: '/run/podman/podman.sock' }],
    };
    const orchestration = makeSubject(undefined, [sidecar, sidecar]);

    await expect(
      orchestration.resolveHostPath('/run/podman/podman.sock'),
    ).resolves.toBe('/podman.sock');
  });

  it('keeps the path when the running containers map it differently', async () => {
    const orchestration = makeSubject(undefined, [
      { Mounts: NODE_MOUNTS },
      { Mounts: [{ Source: '/elsewhere', Destination: '/root/.nosana' }] },
    ]);

    await expect(
      orchestration.resolveHostPath('/root/.nosana/podman/podman.sock'),
    ).resolves.toBe('/root/.nosana/podman/podman.sock');
  });

  it('keeps a path no mount holds', async () => {
    const orchestration = makeSubject({ Mounts: NODE_MOUNTS });

    await expect(orchestration.resolveHostPath('/tmp/x')).resolves.toBe('/tmp/x');
  });

  it('keeps the path on a bare host, without asking the daemon', async () => {
    env.inContainer = false;
    const orchestration = makeSubject({ Mounts: NODE_MOUNTS }, [{ Mounts: NODE_MOUNTS }]);

    await expect(
      orchestration.resolveHostPath('/root/.nosana/podman/podman.sock'),
    ).resolves.toBe('/root/.nosana/podman/podman.sock');
    expect(orchestration.docker.getContainer).not.toHaveBeenCalled();
    expect(orchestration.docker.listContainers).not.toHaveBeenCalled();
  });
});
