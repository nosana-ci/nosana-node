import { describe, it, expect, vi } from 'vitest';
import type { JobDefinition } from '@nosana/kit';

import { cleanupJobResources } from '../cleanupJobResources.js';

describe('cleanupJobResources', () => {
  it('deletes job volumes from both op.args.volumes and legacy container/create-volume across revisions, plus private images', async () => {
    const orchestration = {
      hasVolume: vi.fn().mockResolvedValue(true),
      deleteVolume: vi.fn().mockResolvedValue(undefined),
      deleteImage: vi.fn().mockResolvedValue(undefined),
    };

    const definitions: JobDefinition[] = [
      {
        version: '0.1',
        type: 'container',
        volumes: {
          'model-cache': { type: 'local' },
          'declared-only': { type: 'local' },
        },
        ops: [
          { type: 'container/create-volume', id: 'legacy-vol', args: { name: 'scratch' } },
          {
            type: 'container/run',
            id: 'writer',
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
      {
        version: '0.1',
        type: 'container',
        ops: [
          {
            type: 'container/run',
            id: 'sync',
            args: {
              image: 'amazon/aws-cli:latest',
              volumes: [
                { name: 'model-cache', dest: '/cache', readonly: true },
                { name: 'extra', dest: '/extra' },
              ],
            },
          },
        ],
      },
    ];

    await cleanupJobResources(orchestration, 'job-42', definitions);

    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(4);
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-scratch');
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-model-cache');
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-declared-only');
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-extra');
    expect(orchestration.deleteImage).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteImage).toHaveBeenCalledWith('private.reg/app:v1');
  });
});
