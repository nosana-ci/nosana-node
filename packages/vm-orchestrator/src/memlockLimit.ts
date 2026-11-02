import fs from 'fs';

/** This process's resource limits. */
const PROC_SELF_LIMITS = '/proc/self/limits';

const MEMLOCK_ROW = 'Max locked memory';

/**
 * The soft locked-memory limit, in bytes, of a `/proc/<pid>/limits` file: Infinity when
 * unlimited, undefined when the file cannot be read.
 */
export function readMemlockLimit(limitsFile: string = PROC_SELF_LIMITS): number | undefined {
  let limits: string;
  try {
    limits = fs.readFileSync(limitsFile, 'utf8');
  } catch {
    return undefined;
  }
  const row = limits.split('\n').find((line) => line.startsWith(MEMLOCK_ROW));
  const soft = row?.slice(MEMLOCK_ROW.length).trim().split(/\s+/)[0];
  if (soft === 'unlimited') return Infinity;
  const bytes = Number(soft);
  return soft && Number.isFinite(bytes) ? bytes : undefined;
}
