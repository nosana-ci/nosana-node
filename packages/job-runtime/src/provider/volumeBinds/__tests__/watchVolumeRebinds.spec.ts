import { describe, expect, it, vi } from 'vitest';

const watchContainerStarts = vi.hoisted(() => vi.fn());
vi.mock('@nosana/container-orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nosana/container-orchestrator')>()),
  watchContainerStarts,
}));

import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { watchVolumeRebinds } from '../watchVolumeRebinds.js';

const LABELS = ['com.nosana.job=job-1', 'com.nosana.op'];

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function createOrchestration(running: string[]) {
  return {
    getConnection: vi.fn(() => ({})),
    listContainersByLabels: vi.fn(async () => running.map((Id) => ({ Id }))),
  } as unknown as ContainerOrchestrationInterface;
}

describe('watchVolumeRebinds', () => {
  it('rebinds the containers running now, then each one that starts', async () => {
    let onStart: (id: string) => void = () => undefined;
    watchContainerStarts.mockImplementation((_docker, _labels, callback) => {
      onStart = callback;
      return { stop: vi.fn() };
    });
    const rebindContainer = vi.fn(async () => undefined);
    const orchestration = createOrchestration(['running-1', 'running-2']);

    watchVolumeRebinds(orchestration, LABELS, rebindContainer);
    await settle();
    onStart('restarted');

    expect(orchestration.listContainersByLabels).toHaveBeenCalledWith(LABELS);
    expect(watchContainerStarts).toHaveBeenCalledWith({}, LABELS, expect.any(Function));
    expect(rebindContainer.mock.calls.map(([id]) => id)).toEqual([
      'running-1',
      'running-2',
      'restarted',
    ]);
  });

  it('logs a failed rebind and keeps going', async () => {
    watchContainerStarts.mockReturnValue({ stop: vi.fn() });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rebindContainer = vi
      .fn<(id: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('helper failed'))
      .mockResolvedValue(undefined);

    watchVolumeRebinds(createOrchestration(['a', 'b']), LABELS, rebindContainer);
    await settle();

    expect(rebindContainer).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('Could not bind volumes again in container a: Error: helper failed');
  });
});
