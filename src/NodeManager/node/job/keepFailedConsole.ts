import fs from 'fs/promises';
import path from 'path';

import { describeError } from '@nosana/common';

/** Where the console of a VM that stopped before its result is kept, under the work root. */
const FAILED_CONSOLE_DIR = 'logs';
/** How much of that console is printed with the error. */
const FAILED_CONSOLE_TAIL_LINES = 30;
/** How much of its end is read for those lines: a console can be large. */
const FAILED_CONSOLE_TAIL_BYTES = 64 * 1024;

/**
 * Keeps the console of a job's VM that stopped before its result, which destroying the VM
 * would delete, as `<workRoot>/logs/<job>.console.log`, and prints where with its last lines:
 * the guest's side of why is only there. The console is moved, not copied: a reader holding
 * it open keeps reading it.
 */
export async function keepFailedConsole(
  jobAddress: string,
  consoleFile: string,
  workRoot: string,
): Promise<void> {
  const stopped = `The VM of job ${jobAddress} stopped before its result`;
  try {
    const kept = path.join(workRoot, FAILED_CONSOLE_DIR, `${jobAddress}.console.log`);
    await fs.mkdir(path.dirname(kept), { recursive: true });
    await moveFile(consoleFile, kept);
    const tail = await readLastLines(kept, FAILED_CONSOLE_TAIL_LINES);
    console.error(`${stopped}; its console is kept at ${kept}. Its last lines:\n${tail}`);
  } catch (error) {
    console.error(`${stopped}; its console could not be kept: ${describeError(error)}`);
  }
}

/** Renames the file, or copies it when the target is on another filesystem. */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await fs.copyFile(from, to);
  }
}

/** The last lines of a file, read from its last FAILED_CONSOLE_TAIL_BYTES only. */
async function readLastLines(file: string, lines: number): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, FAILED_CONSOLE_TAIL_BYTES);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } finally {
    await handle.close();
  }
}
