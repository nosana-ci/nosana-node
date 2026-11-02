import fs from 'node:fs';
import path from 'node:path';

/** A process's command name and parent, from `/proc/<pid>/stat`. */
interface ProcStat {
  comm: string;
  ppid: number;
}

/**
 * The process that ran sudo: the parent of the outermost `sudo` among `pid`'s ancestors (sudo
 * may fork itself for a terminal). Undefined when no ancestor is sudo.
 */
export function findSudoCaller(pid: number, procRoot = '/proc'): number | undefined {
  let sudo: number | undefined;
  for (let current = pid; current > 1; ) {
    const stat = readProcStat(procRoot, current);
    if (!stat) return undefined;
    if (stat.comm === 'sudo') sudo = current;
    else if (sudo !== undefined) return current;
    current = stat.ppid;
  }
  return undefined;
}

/** A process's stat; undefined when it cannot be read. */
function readProcStat(procRoot: string, pid: number): ProcStat | undefined {
  let stat: string;
  try {
    stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
  } catch {
    return undefined;
  }
  // `pid (comm) state ppid ...`: comm may hold spaces and parentheses, so split at the last ')'.
  const close = stat.lastIndexOf(')');
  const comm = stat.slice(stat.indexOf('(') + 1, close);
  const [, ppid] = stat.slice(close + 2).split(' ');
  return Number.isInteger(Number(ppid)) ? { comm, ppid: Number(ppid) } : undefined;
}
