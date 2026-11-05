import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach } from 'vitest';

/** Every `VM_*` variable a `--vm` node reads (see readVmHostEnv). */
const VM_HOST_ENV = [
  'VM_HOST_RESERVE_CPUS',
  'VM_HOST_RESERVE_MEMORY',
  'VM_NODE_CPUS',
  'VM_NODE_MEMORY',
] as const;

/** Unsets the `VM_*` variables before each test, and puts them back after it. */
export function isolateVmHostEnv(): void {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of VM_HOST_ENV) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of VM_HOST_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

/** Makes fresh temp dirs on demand, each removed after its test. */
export function useTmpDirs(): (prefix: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });
  return (prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}
