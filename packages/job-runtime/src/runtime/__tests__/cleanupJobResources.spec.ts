import { describe, it, expect, vi } from 'vitest';
import type { JobDefinition } from '@nosana/kit';

import { cleanupJobResources } from '../cleanupJobResources.js';

describe('cleanupJobResources', () => {
  it('deletes authenticated private images and leaves all named volumes (create-volume and op.args.volumes) in the 24h cache', async () => {
    const orchestration = {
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
              image: 'private.reg/app:v1',
              authentication: {
                docker: { server: 'private.reg', username: 'u', password: 'p' },
              },
              volumes: [
                { name: 'scratch', dest: '/scratch' },
                { name: 'model-cache', dest: '/cache' },
              ],
            },
          },
        ],
      },
    ];

    await cleanupJobResources(orchestration, definitions);

    expect(orchestration.deleteImage).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteImage).toHaveBeenCalledWith('private.reg/app:v1');
  });
});
