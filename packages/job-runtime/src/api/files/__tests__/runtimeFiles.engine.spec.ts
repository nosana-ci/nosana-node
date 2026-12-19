import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import Docker from 'dockerode';
import { expect, it } from 'vitest';
import { JOB_LABEL, OP_LABEL } from '@nosana/container-orchestrator';

import { createRuntimeFiles } from '../runtimeFiles.js';

const image = process.env.FILES_TEST_IMAGE;

it.runIf(image)(
  'browses a running container and respects read-only storage',
  async () => {
    const engine = new Docker({
      socketPath: process.env.FILES_TEST_SOCKET ?? '/var/run/docker.sock',
    });
    const job = randomUUID();
    const container = await engine.createContainer({
      Image: image,
      Labels: { [JOB_LABEL]: job, [OP_LABEL]: 'worker' },
      Cmd: ['sleep', '120'],
      HostConfig: {
        NetworkMode: 'none',
        Mounts: [
          { Type: 'volume', Source: job, Target: '/readonly', ReadOnly: true },
        ],
      },
    });
    try {
      await container.start();
      const runtime = {
        getContainer: (id: string) => engine.getContainer(id),
        listContainersByLabels: (label: string[]) =>
          engine.listContainers({ filters: { label } }),
      };
      const files = createRuntimeFiles(runtime);
      const list = (path: string) =>
        files.list(job, { path, includeChanges: true });
      const original = await list('/bin');
      expect(original.entries.length).toBeGreaterThan(0);
      await list('/etc');
      const timings: number[] = [];
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        await list(i % 2 ? '/etc' : '/bin');
        timings.push(performance.now() - start);
      }
      timings.sort((a, b) => a - b);
      console.log(
        'Median repeat folder listing (ms)',
        (timings[4] + timings[5]) / 2,
      );
      await expect(
        files.mkdir(job, { path: '/readonly/new' }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        files.upload(job, {
          path: '/readonly/test',
          content: Readable.from(['x']),
          contentLength: 1,
        }),
      ).rejects.toMatchObject({ status: 403 });
      await list('/tmp');
      await files.mkdir(job, { path: '/tmp/new' });
      expect(
        (await list('/tmp')).entries.some(({ name }) => name === 'new'),
      ).toBe(true);
      const upload = () => ({
        path: '/tmp/new/test',
        content: Readable.from(['x']),
        contentLength: 1,
      });
      await files.upload(job, upload());
      await files.move(job, { from: '/tmp/new/test', to: '/tmp/new/moved' });
      await files.remove(job, { path: '/tmp/new/moved' });
      expect((await list('/tmp/new')).entries).toEqual([]);

      // Only the live volume registry knows about this path.
      const withLiveMount = createRuntimeFiles(runtime, {
        volumes: {
          list: async () => [
            {
              name: 'inputs',
              type: 's3',
              ops: [{ id: 'worker', target: '/tmp/new', readonly: true }],
            },
          ],
        },
      });
      await expect(withLiveMount.upload(job, upload())).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        withLiveMount.remove(job, { path: '/tmp', recursive: true }),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await container.remove({ force: true, v: true });
      await engine.getVolume(job).remove();
    }
  },
  30000,
);
