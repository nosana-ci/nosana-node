import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { findSudoCaller } from '../sudoCaller.js';

describe('findSudoCaller', () => {
  let proc: string;
  /** Fake `/proc` entries: pid → [comm, ppid]. */
  const processes = (tree: Record<number, [string, number]>) => {
    proc = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-'));
    for (const [pid, [comm, ppid]] of Object.entries(tree)) {
      fs.mkdirSync(path.join(proc, pid));
      fs.writeFileSync(path.join(proc, pid, 'stat'), `${pid} (${comm}) S ${ppid} 1 1 0 -1\n`);
    }
  };

  afterEach(() => {
    fs.rmSync(proc, { recursive: true, force: true });
  });

  it('is the parent of the outermost sudo, sudo forked for a terminal and all', () => {
    processes({
      50: ['node', 40],
      40: ['npm exec (x)', 31],
      31: ['env', 30],
      30: ['sudo', 20],
      20: ['sudo', 10],
      10: ['zsh', 1],
    });
    expect(findSudoCaller(50, proc)).toBe(10);
  });

  it('is undefined when no ancestor is sudo', () => {
    processes({ 50: ['node', 10], 10: ['zsh', 1] });
    expect(findSudoCaller(50, proc)).toBeUndefined();
  });
});
