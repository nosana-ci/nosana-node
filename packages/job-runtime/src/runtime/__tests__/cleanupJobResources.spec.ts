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

    const result = await cleanupJobResources(orchestration, 'job-42', definitions);

    expect(result).toEqual({ volumeErrors: [] });
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(4);
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-scratch');
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-model-cache');
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-declared-only');
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-extra');
    expect(orchestration.deleteImage).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteImage).toHaveBeenCalledWith('private.reg/app:v1');
  });

  it('invokes closeVolumes, skips local deletion for cloud volumes, and returns flush errors', async () => {
    const orchestration = {
      hasVolume: vi.fn().mockResolvedValue(true),
      deleteVolume: vi.fn().mockResolvedValue(undefined),
      deleteImage: vi.fn().mockResolvedValue(undefined),
    };
    const closeVolumes = vi.fn().mockResolvedValue({
      errors: ['Cloud volume "workspace" flush incomplete (1 errored upload(s))'],
    });

    const definitions: JobDefinition[] = [
      {
        version: '0.1',
        type: 'container',
        volumes: {
          workspace: {
            type: 's3',
            bucket: 'my-bucket/demo',
            url: 'http://local-s3:9000',
            IAM: { REGION: 'us-east-1', ACCESS_KEY_ID: 'k', SECRET_ACCESS_KEY: 's' },
          },
        },
        ops: [
          {
            type: 'container/run',
            id: 'writer',
            args: {
              image: 'alpine:3.20',
              volumes: [
                { name: 'workspace', dest: '/workspace' },
                { name: 'scratch', dest: '/scratch' },
              ],
            },
          },
        ],
      },
    ];

    const result = await cleanupJobResources(orchestration, 'job-42', definitions, closeVolumes);

    expect(closeVolumes).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      volumeErrors: ['Cloud volume "workspace" flush incomplete (1 errored upload(s))'],
    });
    expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-scratch');
  });

  it('captures unexpected closeVolumes exceptions without blocking local cleanup', async () => {
    const orchestration = {
      hasVolume: vi.fn().mockResolvedValue(true),
      deleteVolume: vi.fn().mockResolvedValue(undefined),
      deleteImage: vi.fn().mockResolvedValue(undefined),
    };
    const closeVolumes = vi.fn().mockRejectedValue(new Error('socket exploded'));

    const definitions: JobDefinition[] = [
      {
        version: '0.1',
        type: 'container',
        ops: [
          {
            type: 'container/run',
            id: 'writer',
            args: {
              image: 'alpine:3.20',
              volumes: [{ name: 'scratch', dest: '/scratch' }],
            },
          },
        ],
      },
    ];

    const result = await cleanupJobResources(orchestration, 'job-42', definitions, closeVolumes);

    expect(result).toEqual({
      volumeErrors: ['Cloud volume cleanup failed: socket exploded'],
    });
    expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-42-scratch');
  });
});
