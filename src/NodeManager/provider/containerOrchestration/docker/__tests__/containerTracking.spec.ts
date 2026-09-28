import { describe, it, expect, vi, beforeEach } from 'vitest';

import { DockerContainerOrchestration } from '../index.js';
import { NodeRepository } from '../../../../repository/NodeRepository.js';

/**
 * Every container the node starts is recorded through the orchestration layer
 * and forgotten when it is deleted, so a resync has an accurate list of what to
 * reap. The persistent proxies opt out with `track: false`.
 */

function makeSubject() {
  const trackContainer = vi.fn();
  const untrackContainer = vi.fn();
  const repository = { trackContainer, untrackContainer } as unknown as NodeRepository;

  const orchestration = new DockerContainerOrchestration(
    '/tmp/does-not-connect.sock',
    'all',
    undefined,
    repository,
  );

  const started = { id: 'created-id', start: vi.fn(async () => {}) };
  const forDelete = {
    stop: vi.fn(async () => {}),
    inspect: vi.fn(async () => ({ Id: 'resolved-id' })),
    remove: vi.fn(async () => {}),
  };

  orchestration.docker = {
    createContainer: vi.fn(async () => started),
    getContainer: vi.fn(() => forDelete),
  } as unknown as typeof orchestration.docker;

  return { orchestration, trackContainer, untrackContainer, started, forDelete };
}

describe('container tracking in the orchestration layer', () => {
  let subject: ReturnType<typeof makeSubject>;

  beforeEach(() => {
    subject = makeSubject();
  });

  it('records a container started through runContainer', async () => {
    await subject.orchestration.runContainer({ name: 'download' } as any);

    expect(subject.trackContainer).toHaveBeenCalledWith('created-id', {
      name: 'download',
    });
  });

  it('records a container started through runFlowContainer', async () => {
    await subject.orchestration.runFlowContainer('img', { name: 'flow-1-0' });

    expect(subject.trackContainer).toHaveBeenCalledWith('created-id', {
      name: 'flow-1-0',
    });
  });

  it('does not record a container that opts out with track:false', async () => {
    await subject.orchestration.runFlowContainer('img', {
      name: 'frpc-api-node',
      track: false,
    });

    expect(subject.trackContainer).not.toHaveBeenCalled();
  });

  it('forgets a container by its resolved id when it is deleted', async () => {
    await subject.orchestration.stopAndDeleteContainer('flow-1-0');

    // Keyed by inspect().Id, so passing a name still untracks the recorded id.
    expect(subject.untrackContainer).toHaveBeenCalledWith('resolved-id');
  });

  it('forgets a container that is already gone (auto-removed on exit)', async () => {
    subject.forDelete.inspect.mockRejectedValue({ statusCode: 404 });

    await subject.orchestration.stopAndDeleteContainer('created-id');

    // Nothing to remove, but the stale entry must not linger.
    expect(subject.untrackContainer).toHaveBeenCalledWith('created-id');
  });

  it('keeps a container tracked when removal fails for any other reason', async () => {
    subject.forDelete.remove.mockRejectedValue({ statusCode: 409 });

    await subject.orchestration.stopAndDeleteContainer('created-id');

    // Still present (e.g. a volume in use), so a resync retries rather than
    // forgetting a live container.
    expect(subject.untrackContainer).not.toHaveBeenCalled();
  });
});
