import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRuntimeSeed } from '@nosana/job-runtime/host';

import { JobRuntimeSession } from '../JobRuntimeSession.js';

const SNAPSHOT = { images: {}, volumes: {}, marketImages: [], marketVolumes: [] };
const DEFINITION = { version: '0.1', type: 'container', ops: [] } as any;

describe('JobRuntimeSession seed', () => {
  let dataDir: string;
  let environment: any;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-'));
    environment = {
      cacheSnapshot: () => SNAPSHOT,
      writeBackCache: vi.fn(),
      start: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      // The sidecar never exits here: only the seed it starts from is tested.
      wait: () => new Promise(() => undefined),
    };
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const seedOf = async (options: { noSwap?: boolean }) => {
    const session = new JobRuntimeSession({
      sdk: {} as any,
      environment,
      dataDir,
      jobAddress: 'bench-1',
      project: 'node-1',
      inline: DEFINITION,
      ...options,
    });
    await session.start();
    const seed = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'jobs', 'bench-1', 'seed.json'), 'utf8'),
    ) as JobRuntimeSeed;
    await session.remove();
    return seed;
  };

  it('asks the runtime to keep an inline run out of swap when told to', async () => {
    expect((await seedOf({ noSwap: true })).inline).toEqual({
      definition: DEFINITION,
      project: 'node-1',
      host: 'node-1',
      noSwap: true,
    });
  });

  it('leaves swap alone otherwise', async () => {
    expect((await seedOf({})).inline).not.toHaveProperty('noSwap');
  });
});
