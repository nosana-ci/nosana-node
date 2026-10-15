import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';

import { createSidecarTerminal } from '../terminal.js';
import { JOB, fakeDocker, opListing } from './fakeDocker.js';

describe('createSidecarTerminal', () => {
  it('opens a PTY exec in the one running op container of the job', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a')];
    const stream = new PassThrough();
    const exec = {
      start: vi.fn(async () => stream),
      resize: vi.fn(async () => undefined),
      inspect: vi.fn(async () => ({ Running: false, ExitCode: 3 })),
    };
    docker.getContainer('c1').exec.mockResolvedValue(exec);

    const session = await createSidecarTerminal(client)(JOB, {
      op: 'op-a',
      cols: 5000,
      rows: 0,
    });

    expect(docker.listContainers).toHaveBeenCalledWith({
      all: false,
      filters: {
        label: [`com.nosana.job=${JOB}`, 'com.nosana.op=op-a'],
        status: ['running'],
      },
    });
    expect(docker.getContainer('c1').exec).toHaveBeenCalledWith(
      expect.objectContaining({ Tty: true, AttachStdin: true }),
    );
    expect(exec.resize).toHaveBeenCalledWith({ h: 1, w: 1000 });
    expect(await session.inspectExitCode()).toBe(3);
    session.close();
    expect(stream.destroyed).toBe(true);
  });

  it('refuses no container, several containers and unsafe selectors', async () => {
    const { docker, client, state } = fakeDocker();
    const terminal = createSidecarTerminal(client);

    await expect(terminal(JOB, {})).rejects.toThrow('No running container');

    state.listing = [opListing('c1', 'op-a'), opListing('c2', 'op-b')];
    await expect(terminal(JOB, {})).rejects.toThrow('specify an operation');
    expect(docker.listContainers).toHaveBeenLastCalledWith({
      all: false,
      filters: {
        label: [`com.nosana.job=${JOB}`, 'com.nosana.op'],
        status: ['running'],
      },
    });

    await expect(terminal(JOB, { op: 'a b' })).rejects.toThrow(
      'Invalid operation selector',
    );
  });
});
