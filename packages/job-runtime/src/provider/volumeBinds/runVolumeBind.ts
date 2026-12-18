import { execFile } from 'node:child_process';

/** Where the job runtime image installs volume-bind (packages/job-runtime/Dockerfile). */
const VOLUME_BIND_PATH = '/usr/local/bin/nosana-volume-bind';
const VOLUME_BIND_TIMEOUT_MS = 30_000;

export type VolumeBindResult = { exitCode: number; output: string };

/** Runs volume-bind with `args`; how it went is the result, not a rejection. */
export type VolumeBindRunner = (args: readonly string[]) => Promise<VolumeBindResult>;

/**
 * Runs volume-bind as a child process. A run that cannot start, or is killed
 * at the timeout, ends with exit code 1 and the reason as its output, as a
 * failed change does.
 */
export const runVolumeBind: VolumeBindRunner = (args) =>
  new Promise((resolve) => {
    execFile(
      VOLUME_BIND_PATH,
      [...args],
      { timeout: VOLUME_BIND_TIMEOUT_MS, encoding: 'utf8' },
      (error, _stdout, stderr) => {
        if (!error) return resolve({ exitCode: 0, output: stderr.trim() });
        const exitCode = typeof error.code === 'number' ? error.code : 1;
        resolve({ exitCode, output: stderr.trim() || error.message });
      },
    );
  });
