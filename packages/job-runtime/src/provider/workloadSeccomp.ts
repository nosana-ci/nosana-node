import fs from 'node:fs/promises';
import path from 'node:path';

import {
  jobSeccompProfile,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import { JOB_RUNTIME_FILES } from '../host/contract.js';

export type WorkloadSeccomp = { profile: string; path: string };

/** Docker takes the profile inline; podman reads it from a file in the job directory. */
export async function prepareWorkloadSeccomp(
  hostDir: string,
  orchestration: Pick<ContainerOrchestrationInterface, 'resolveHostPath'>,
): Promise<WorkloadSeccomp> {
  const profile = jobSeccompProfile();
  const file = path.join(hostDir, JOB_RUNTIME_FILES.seccomp);
  await fs.writeFile(file, profile);
  return { profile, path: await orchestration.resolveHostPath(file) };
}
