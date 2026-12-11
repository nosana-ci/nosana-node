import { describe, expect, it, vi } from 'vitest';
import type { Flow, FlowSecrets } from '@nosana/kit';

import type { FlowRepository } from '../../ports/index.js';
import { setEndpointStatus } from '../setEndpointStatus.js';

const job = 'job-1';

const endpoint = (opID: string, port: number | string) => ({
  opID,
  port,
  url: `https://${opID}-${port}.node.example`,
  status: 'ONLINE' as const,
});

/** A repository holding just the job's secrets, recording what is written back. */
function repositoryWith(secrets: FlowSecrets) {
  const updateflowStateSecret = vi.fn();
  const repository = {
    getFlow: () => ({ state: { secrets } }) as unknown as Flow,
    updateflowStateSecret,
  } as unknown as FlowRepository;
  return { repository, updateflowStateSecret };
}

describe('setEndpointStatus', () => {
  it('changes only the endpoint the op publishes on that port', () => {
    const { repository, updateflowStateSecret } = repositoryWith({
      [job]: {
        api: endpoint('serve', 8000),
        metrics: endpoint('serve', 9000),
        other: endpoint('sidecar', 8000),
      },
    });

    expect(setEndpointStatus(repository, job, 'serve', '8000', 'OFFLINE')).toBe(
      true,
    );
    expect(updateflowStateSecret).toHaveBeenCalledWith(job, {
      [job]: {
        api: { ...endpoint('serve', 8000), status: 'OFFLINE' },
        metrics: endpoint('serve', 9000),
        other: endpoint('sidecar', 8000),
      },
    });
  });

  it('writes nothing when the op publishes nothing on that port', () => {
    const { repository, updateflowStateSecret } = repositoryWith({
      [job]: { api: endpoint('serve', 8000) },
    });

    expect(setEndpointStatus(repository, job, 'serve', 9000, 'ONLINE')).toBe(
      false,
    );
    expect(updateflowStateSecret).not.toHaveBeenCalled();
  });

  it('writes nothing for a job whose endpoints are not recorded', () => {
    const { repository, updateflowStateSecret } = repositoryWith({
      [job]: 'private',
    });

    expect(setEndpointStatus(repository, job, 'serve', 8000, 'ONLINE')).toBe(
      false,
    );
    expect(updateflowStateSecret).not.toHaveBeenCalled();
  });
});
