import fs from 'fs';
import path from 'path';

import { VM_IMAGE_CACHE_DIR } from '../imageCache.js';
import type { VmHostAccess } from './VmHostAccess.js';

/**
 * Whether the user may write the work root, its dirs (the VMs' and the image cache) and the
 * cache's image dirs: a run as another user (root) leaves dirs this one can neither download
 * into nor sweep.
 */
export function workRootProblems(workRoot: string, host: VmHostAccess): string[] {
  const cacheDir = path.join(workRoot, VM_IMAGE_CACHE_DIR);
  const dirs = [workRoot, ...subDirs(workRoot), ...subDirs(cacheDir)];
  const unwritable = dirs.filter(
    (dir) => !host.canAccess(dir, fs.constants.W_OK | fs.constants.X_OK),
  );
  if (unwritable.length === 0) return [];
  return [
    `cannot write ${unwritable.join(', ')}, left by a run as another user: chown ` +
      `${workRoot} to this user`,
  ];
}

function subDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}
