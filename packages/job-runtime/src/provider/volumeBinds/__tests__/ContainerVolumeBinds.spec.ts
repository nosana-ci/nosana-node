import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  JOB_LABEL,
  OP_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import type { VolumeAttachment } from '../../cloudVolumes/volumeAttachments.js';
import { volumeSidecarName } from '../../rclone/rcloneSidecarLayout.js';
import {
  ContainerVolumeBinds,
  VolumeBindError,
  VolumeBindTargetError,
  type AttachedVolume,
} from '../ContainerVolumeBinds.js';
import type { VolumeBindRunner } from '../runVolumeBind.js';

const MOUNTED_AT = '2026-01-01T12:00:00.000Z';
const BEFORE = '2026-01-01T11:00:00.000Z';
const AFTER = '2026-01-01T13:00:00.000Z';

const TARGETS: VolumeAttachment[] = [
  { opId: 'trainer', target: '/home/data', readonly: false, kind: 'live' },
];
const VOLUME: AttachedVolume = {
  name: 'datasets',
  mountedAt: MOUNTED_AT,
  attachments: [
    ...TARGETS,
    { opId: 'evaluator', target: '/data', readonly: true, kind: 'definition' },
  ],
};

const SIDECAR = volumeSidecarName('job-1', 'datasets');
const VOLUME_PATH = '/mnt/rclone/data';
const RESERVED = ['--reserved', '/proc', '--reserved', '/sys', '--reserved', '/dev'];

type FakeContainer = { op?: string; pid: number; running?: boolean; created?: string };

function createBinds(
  opContainers: Record<string, FakeContainer> = { 'c-1': { op: 'trainer', pid: 101 } },
  sidecar: FakeContainer | 'absent' = { pid: 88 },
) {
  const containers: Record<string, FakeContainer> = {
    ...opContainers,
    ...(sidecar === 'absent' ? {} : { [SIDECAR]: sidecar }),
  };
  const orchestration = {
    doesContainerExist: vi.fn(async (id: string) => id in containers),
    listContainersByLabels: vi.fn(async (labels: string[]) => {
      const op = labels.find((label) => label.startsWith(`${OP_LABEL}=`))?.split('=')[1];
      return Object.entries(containers)
        .filter(([, container]) => container.op === op)
        .map(([Id]) => ({ Id }));
    }),
    getContainer: vi.fn((id: string) => ({
      inspect: async () => ({
        Id: id,
        State: { Running: containers[id].running ?? true, Pid: containers[id].pid },
        Config: { Labels: containers[id].op ? { [OP_LABEL]: containers[id].op } : {} },
        Created: containers[id].created ?? BEFORE,
      }),
    })),
  };
  const runVolumeBind = vi.fn<VolumeBindRunner>(async () => ({ exitCode: 0, output: '' }));
  const binds = new ContainerVolumeBinds({
    orchestration: orchestration as unknown as ContainerOrchestrationInterface,
    jobId: 'job-1',
    runVolumeBind,
  });
  return { binds, orchestration, runVolumeBind };
}

describe('ContainerVolumeBinds', () => {
  let fixture: ReturnType<typeof createBinds>;
  beforeEach(() => {
    fixture = createBinds({
      'c-1': { op: 'trainer', pid: 101 },
      'c-2': { op: 'trainer', pid: 102 },
      'c-3': { op: 'trainer', pid: 103, running: false },
    });
  });

  it('binds each target in the namespace of each running container of its op', async () => {
    await fixture.binds.bind('datasets', TARGETS);

    expect(fixture.orchestration.listContainersByLabels).toHaveBeenCalledWith([
      `${JOB_LABEL}=job-1`,
      `${OP_LABEL}=trainer`,
    ]);
    expect(fixture.runVolumeBind.mock.calls.map(([args]) => args)).toEqual([
      ['bind', ...RESERVED, '101:c-1', '/home/data', `88:${SIDECAR}`, VOLUME_PATH],
      ['bind', ...RESERVED, '102:c-2', '/home/data', `88:${SIDECAR}`, VOLUME_PATH],
    ]);
  });

  it('unbinds naming the volume while its sidecar runs, and without it once the sidecar is gone', async () => {
    await fixture.binds.unbind('datasets', TARGETS);
    const gone = createBinds({ 'c-1': { op: 'trainer', pid: 101 } }, { pid: 88, running: false });
    await gone.binds.unbind('datasets', TARGETS);

    expect(fixture.runVolumeBind.mock.calls.map(([args]) => args)).toEqual([
      ['unbind', '101:c-1', '/home/data', `88:${SIDECAR}`, VOLUME_PATH],
      ['unbind', '102:c-2', '/home/data', `88:${SIDECAR}`, VOLUME_PATH],
    ]);
    expect(gone.runVolumeBind.mock.calls.map(([args]) => args)).toEqual([
      ['unbind', '101:c-1', '/home/data'],
    ]);
  });

  it('refuses to bind while the volume has no running sidecar', async () => {
    for (const sidecar of ['absent', { pid: 88, running: false }] as const) {
      const { binds, runVolumeBind } = createBinds(undefined, sidecar);

      await expect(binds.bind('datasets', TARGETS)).rejects.toThrow(/sidecar is not running/);
      expect(runVolumeBind).not.toHaveBeenCalled();
    }
  });

  it('runs nothing while the op has no running container', async () => {
    const { binds, runVolumeBind } = createBinds({});

    await binds.bind('datasets', TARGETS);

    expect(runVolumeBind).not.toHaveBeenCalled();
  });

  it("reports an unusable target as the requester's error and anything else as a failure", async () => {
    const { binds, runVolumeBind } = createBinds();
    runVolumeBind.mockResolvedValueOnce({ exitCode: 3, output: '/home/data is a file' });
    await expect(binds.bind('datasets', TARGETS)).rejects.toBeInstanceOf(VolumeBindTargetError);

    runVolumeBind.mockResolvedValueOnce({ exitCode: 1, output: 'operation not permitted' });
    await expect(binds.unbind('datasets', TARGETS)).rejects.toThrow(VolumeBindError);
    await expect(binds.unbind('datasets', TARGETS)).resolves.toBeUndefined();
  });

  it('binds again in a restarted container every volume of its op, live or from its definition', async () => {
    const { binds, runVolumeBind } = createBinds({
      'c-1': { op: 'trainer', pid: 101 },
      'c-2': { op: 'evaluator', pid: 102 },
      'c-9': { op: 'other', pid: 109 },
    });

    for (const id of ['c-1', 'c-2', 'c-9']) await binds.rebindContainer(id, [VOLUME]);

    expect(runVolumeBind.mock.calls.map(([args]) => args)).toEqual([
      ['bind', ...RESERVED, '101:c-1', '/home/data', `88:${SIDECAR}`, VOLUME_PATH],
      ['bind', '--readonly', ...RESERVED, '102:c-2', '/data', `88:${SIDECAR}`, VOLUME_PATH],
    ]);
  });

  it('binds nothing in a container created after the volume mounted', async () => {
    const { binds, runVolumeBind } = createBinds({ 'c-1': { op: 'trainer', pid: 101, created: AFTER } });

    await binds.rebindContainer('c-1', [VOLUME]);

    expect(runVolumeBind).not.toHaveBeenCalled();
  });

  it('names the labels of op containers, whose starts call for a rebind', () => {
    expect(fixture.binds.opContainerLabels()).toEqual([`${JOB_LABEL}=job-1`, OP_LABEL]);
  });
});
