import { describe, it, expect, vi } from 'vitest';
import type { Flow, OperationArgsMap } from '@nosana/kit';

import {
  collectCreatedVolumeNames,
  resolveOperationVolumes,
} from '../resolveOperationVolumes.js';

function makeFlow(
  ops: Flow['jobDefinition']['ops'],
  revisions?: Flow['revisions'],
): Flow {
  return {
    id: 'job-123',
    project: 'project-A',
    jobDefinition: {
      version: '0.1',
      type: 'container',
      ops,
    },
    state: {
      status: 'running',
      startTime: Date.now(),
      endTime: null,
      opStates: [],
    },
    ...(revisions ? { revisions } : {}),
  };
}

describe('resolveOperationVolumes', () => {
  it('returns an empty list when the operation declares no volumes', async () => {
    const resources = { getSharedVolumes: vi.fn() };
    const flow = makeFlow([{ id: 'op1', type: 'container/run', args: { image: 'ubuntu' } }]);

    const mounts = await resolveOperationVolumes(
      { image: 'ubuntu' },
      flow,
      resources,
      new AbortController(),
    );

    expect(mounts).toEqual([]);
    expect(resources.getSharedVolumes).not.toHaveBeenCalled();
  });

  it('resolves named volumes through shared cache when no container/create-volume op exists', async () => {
    const controller = new AbortController();
    const resources = {
      getSharedVolumes: vi.fn().mockResolvedValue([
        { name: 'docker-vol-1', dest: '/cache', readonly: false },
        { name: 'docker-vol-2', dest: '/models', readonly: true },
      ]),
    };
    const args: OperationArgsMap['container/run'] = {
      image: 'ubuntu',
      volumes: [
        { name: 'cache', dest: '/cache' },
        { name: 'models', dest: '/models', readonly: true },
      ],
    };
    const flow = makeFlow([{ id: 'op1', type: 'container/run', args }]);

    const mounts = await resolveOperationVolumes(args, flow, resources, controller);

    expect(resources.getSharedVolumes).toHaveBeenCalledWith(
      args.volumes,
      controller,
      'project-A',
    );
    expect(mounts).toEqual([
      { name: 'docker-vol-1', dest: '/cache', readonly: false },
      { name: 'docker-vol-2', dest: '/models', readonly: true },
    ]);
  });

  it('mounts legacy job-scoped volumes for container/create-volume ops and respects readonly', async () => {
    const resources = { getSharedVolumes: vi.fn() };
    const args: OperationArgsMap['container/run'] = {
      image: 'ubuntu',
      volumes: [
        { name: 'legacy-rw', dest: '/data' },
        { name: 'legacy-ro', dest: '/readonly', readonly: true },
      ],
    };
    const flow = makeFlow([
      { id: 'v1', type: 'container/create-volume', args: { name: 'legacy-rw' } },
      { id: 'v2', type: 'container/create-volume', args: { name: 'legacy-ro' } },
      { id: 'op1', type: 'container/run', args },
    ]);

    const mounts = await resolveOperationVolumes(
      args,
      flow,
      resources,
      new AbortController(),
    );

    expect(resources.getSharedVolumes).not.toHaveBeenCalled();
    expect(mounts).toEqual([
      { name: 'job-123-legacy-rw', dest: '/data', readonly: false },
      { name: 'job-123-legacy-ro', dest: '/readonly', readonly: true },
    ]);
  });

  it('recognises container/create-volume ops declared in prior revisions', async () => {
    const resources = { getSharedVolumes: vi.fn() };
    const args: OperationArgsMap['container/run'] = {
      image: 'ubuntu',
      volumes: [{ name: 'prior-vol', dest: '/prior', readonly: true }],
    };
    const flow = makeFlow(
      [{ id: 'op2', type: 'container/run', args }],
      [
        {
          jobDefinition: {
            version: '0.1',
            type: 'container',
            ops: [{ id: 'v1', type: 'container/create-volume', args: { name: 'prior-vol' } }],
          },
          opStates: [],
        },
      ],
    );

    expect(collectCreatedVolumeNames(flow)).toEqual(new Set(['prior-vol']));

    const mounts = await resolveOperationVolumes(
      args,
      flow,
      resources,
      new AbortController(),
    );

    expect(resources.getSharedVolumes).not.toHaveBeenCalled();
    expect(mounts).toEqual([
      { name: 'job-123-prior-vol', dest: '/prior', readonly: true },
    ]);
  });

  it('preserves mount order when mixing legacy and shared volumes in one operation', async () => {
    const controller = new AbortController();
    const resources = {
      getSharedVolumes: vi.fn().mockResolvedValue([
        { name: 'cached-shared-vol', dest: '/shared', readonly: true },
      ]),
    };
    const args: OperationArgsMap['container/run'] = {
      image: 'ubuntu',
      volumes: [
        { name: 'legacy', dest: '/legacy' },
        { name: 'shared', dest: '/shared', readonly: true },
      ],
    };
    const flow = makeFlow([
      { id: 'v1', type: 'container/create-volume', args: { name: 'legacy' } },
      { id: 'op1', type: 'container/run', args },
    ]);

    const mounts = await resolveOperationVolumes(args, flow, resources, controller);

    expect(resources.getSharedVolumes).toHaveBeenCalledWith(
      [{ name: 'shared', dest: '/shared', readonly: true }],
      controller,
      'project-A',
    );
    expect(mounts).toEqual([
      { name: 'job-123-legacy', dest: '/legacy', readonly: false },
      { name: 'cached-shared-vol', dest: '/shared', readonly: true },
    ]);
  });
});
