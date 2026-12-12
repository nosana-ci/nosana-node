import { describe, it, expect, vi } from 'vitest';
import type { JobDefinition } from '@nosana/kit';

import { cleanupJobResources } from '../cleanupJobResources.js';

describe('cleanupJobResources', () => {
  it('deletes legacy container/create-volume volumes and leaves shared op.args.volumes intact for 24h caching', async () => {
    const orchestration = {
      hasVolume: vi.fn().mockResolvedValue(true),
      deleteVolume: vi.fn().mockResolvedValue(undefined),
      deleteImage: vi.fn().mockResolvedValue(undefined),
    };

    const definitions: JobDefinition[] = [
      {
        version: '0.1',
        type: 'container',
        ops: [
          { type: 'container/create-volume', id: 'legacy-vol', args: { name: 'scratch' } },
          {
            type: 'container/run',
            id: 'worker',
            args: {
              image: 'ubuntu',
              volumes: [
                { name: 'scratch', dest: '/scratch' },
                { name: 'model-cache', dest: '/cache' },
              ],
            },
          },
        ],
      },
    ];

    await cleanupJobResources(orchestration, 'job-42', definitions);

    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-scratch');
  });
});
