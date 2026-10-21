import { describe, it, expect, vi } from 'vitest';

import { DockerContainerOrchestration } from '../index.js';

/**
 * A job's sidecar has every container it starts carry the job and the node,
 * whatever starts it, so the node finds what a sidecar left by label.
 */

function makeSubject(labels?: Record<string, string>) {
  const orchestration = new DockerContainerOrchestration(
    '/tmp/does-not-connect.sock',
    'all',
    undefined,
    { labels },
  );
  const createContainer = vi.fn(async () => ({ id: 'id', start: vi.fn(async () => {}) }));
  orchestration.docker = { createContainer } as unknown as typeof orchestration.docker;
  return { orchestration, createContainer };
}

const created = (createContainer: ReturnType<typeof vi.fn>) =>
  (createContainer.mock.calls[0] as any[])[0];

describe('labels every container carries', () => {
  it('stamps them on a flow container, under the run’s own', async () => {
    const { orchestration, createContainer } = makeSubject({ job: 'j', node: 'n' });

    await orchestration.runFlowContainer('img', {
      name: 'op',
      labels: { node: 'run', op: 'o' },
    });

    expect(created(createContainer).Labels).toEqual({ job: 'j', node: 'run', op: 'o' });
  });

  it('stamps them on a plain container, a resource download’s', async () => {
    const { orchestration, createContainer } = makeSubject({ job: 'j' });

    await orchestration.runContainer({ Image: 'resource-manager' } as any);

    expect(created(createContainer).Labels).toEqual({ job: 'j' });
  });

  it('adds nothing without them', async () => {
    const { orchestration, createContainer } = makeSubject();

    await orchestration.runContainer({ Image: 'resource-manager' } as any);

    expect(created(createContainer)).not.toHaveProperty('Labels');
  });
});
