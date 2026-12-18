import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import { jobSeccompProfile } from '@nosana/container-orchestrator';

import { prepareWorkloadSeccomp } from '../workloadSeccomp.js';

it('writes the profile to the job directory and names its host path', async () => {
  const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workload-seccomp-'));
  const orchestration = { resolveHostPath: async (p: string) => `/host${p}` };
  const file = path.join(hostDir, 'seccomp.json');
  try {
    expect(await prepareWorkloadSeccomp(hostDir, orchestration)).toEqual({
      profile: jobSeccompProfile(),
      path: `/host${file}`,
    });
    expect(await fs.readFile(file, 'utf8')).toBe(jobSeccompProfile());
  } finally {
    await fs.rm(hostDir, { recursive: true });
  }
});
