import { execFile, type ChildProcess, type SpawnOptions } from 'child_process';
import { once } from 'events';
import { closeSync, openSync } from 'fs';
import fs from 'fs/promises';
import { promisify } from 'util';

import { describeError } from './util.js';

const execFileAsync = promisify(execFile);

/** Spawn a process (QEMU, socat). Injectable so tests don't launch a real hypervisor. */
export type SpawnLike = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
/** Run a process to completion (qemu-img, the ISO tool). Injectable for tests. */
export type RunLike = (command: string, args: string[]) => Promise<void>;
/** Run a process to completion, resolving with its stdout (`qemu-img info`). */
export type RunForOutput = (command: string, args: string[]) => Promise<string>;
/** Signal a process (a negative pid: its process group). Injectable for tests. */
export type KillLike = (pid: number, signal: NodeJS.Signals) => void;

/** Run a process to completion; rejects when it fails. */
export async function runToCompletion(command: string, args: string[]): Promise<void> {
  await execFileAsync(command, args);
}

/** Run a process to completion and resolve with its stdout. */
export async function runForOutput(command: string, args: string[]): Promise<string> {
  return (await execFileAsync(command, args)).stdout;
}

/** Signal a real process. */
export function killPid(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

/** Is a process with this pid alive? EPERM means "alive, just not ours". */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return describeError(error).code === 'EPERM';
  }
}

/**
 * Spawn a process that outlives this one: its own session (`detached`, so no
 * signal to the node's process group or terminal reaches it), its output
 * appended to `logPath`, and not keeping this process's event loop alive. The
 * log is opened and closed synchronously so the child's 'error' event cannot
 * fire before the caller listens for it.
 */
export function spawnDetached(
  spawn: SpawnLike,
  command: string,
  args: string[],
  logPath: string,
): ChildProcess {
  const fd = openSync(logPath, 'a');
  try {
    const child = spawn(command, args, { detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

/** SIGKILL a process; one already gone is not an error. */
export function killProcess(kill: KillLike, pid: number): void {
  try {
    kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** SIGKILL a detached process with the children it forked (its process group). */
export function killProcessGroup(kill: KillLike, pid: number): void {
  try {
    kill(-pid, 'SIGKILL');
  } catch {
    killProcess(kill, pid);
  }
}

/** Has a child this process spawned exited (been reaped)? */
export function hasExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/** Resolves with a child's exit code once it has exited (been reaped). */
export async function childExit(child: ChildProcess): Promise<number | null> {
  if (hasExited(child)) return child.exitCode;
  const [code] = await once(child, 'exit');
  return code;
}

/** Read a pid's command line (Linux procfs); undefined when unknowable. */
export async function procCmdline(pid: number | string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    return raw.replaceAll('\0', ' ');
  } catch {
    return undefined;
  }
}

/** Every process's command line (Linux procfs); undefined when /proc cannot be listed. */
export async function procCommandLines(): Promise<string[] | undefined> {
  const pids = await listPids();
  if (!pids) return undefined;
  const lines = await Promise.all(pids.map(procCmdline));
  return lines.filter((line): line is string => line !== undefined);
}

async function listPids(): Promise<string[] | undefined> {
  try {
    return (await fs.readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
  } catch {
    return undefined;
  }
}
