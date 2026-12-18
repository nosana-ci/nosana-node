import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { watchContainerStarts, type ContainerStartWatch } from '../watchContainerStarts.js';

const JOB_LABELS = { 'com.nosana.job': 'job-1' };

function startEvent(id: string, time = 100, labels: Record<string, string> = JOB_LABELS): string {
  const event = { Type: 'container', Action: 'start', time, Actor: { ID: id, Attributes: labels } };
  return `${JSON.stringify(event)}\n`;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('watchContainerStarts', () => {
  let watch: ContainerStartWatch | undefined;
  afterEach(() => watch?.stop());

  it('reports each started container, also when an event spans chunks', async () => {
    const stream = new PassThrough();
    const docker = { getEvents: vi.fn(async () => stream) };
    const started: string[] = [];

    watch = watchContainerStarts(docker as never, ['com.nosana.job=job-1'], (id) => started.push(id));
    await settle();
    const event = startEvent('abc');
    stream.write(event.slice(0, 10));
    stream.write(event.slice(10) + startEvent('def'));
    await settle();

    expect(started).toEqual(['abc', 'def']);
    expect(docker.getEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: { type: ['container'], event: ['start'], label: ['com.nosana.job=job-1'] },
      }),
    );
  });

  it('reports only containers with every label, whatever the runtime lets through', async () => {
    const stream = new PassThrough();
    const docker = { getEvents: vi.fn(async () => stream) };
    const started: string[] = [];

    watch = watchContainerStarts(
      docker as never,
      ['com.nosana.job=job-1', 'com.nosana.op'],
      (id) => started.push(id),
    );
    await settle();
    stream.write(startEvent('helper'));
    stream.write(startEvent('other-job', 100, { 'com.nosana.job': 'job-2', 'com.nosana.op': 'a' }));
    stream.write(startEvent('op', 100, { ...JOB_LABELS, 'com.nosana.op': 'a' }));
    await settle();

    expect(started).toEqual(['op']);
  });

  it('reopens a dropped stream from the last event seen', async () => {
    const first = new PassThrough();
    const second = new PassThrough();
    const docker = { getEvents: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second) };
    const started: string[] = [];

    watch = watchContainerStarts(docker as never, [], (id) => started.push(id), 0);
    await settle();
    first.write(startEvent('abc', 1234));
    first.end();
    await settle();
    second.write(startEvent('def', 1240));
    await settle();

    expect(started).toEqual(['abc', 'def']);
    expect(docker.getEvents).toHaveBeenLastCalledWith(expect.objectContaining({ since: 1234 }));
  });

  it('reopens the stream after an unreadable event', async () => {
    const first = new PassThrough();
    const second = new PassThrough();
    const docker = { getEvents: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second) };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    watch = watchContainerStarts(docker as never, [], () => undefined, 0);
    await settle();
    first.write('not json\n');
    await settle();

    expect(docker.getEvents).toHaveBeenCalledTimes(2);
    expect(first.destroyed).toBe(true);
  });

  it('stops reopening once stopped', async () => {
    const stream = new PassThrough();
    const docker = { getEvents: vi.fn(async () => stream) };

    watch = watchContainerStarts(docker as never, [], () => undefined, 0);
    await settle();
    watch.stop();
    stream.end();
    await settle();

    expect(docker.getEvents).toHaveBeenCalledTimes(1);
  });
});
