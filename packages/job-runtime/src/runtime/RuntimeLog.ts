import chalk from 'chalk';
import {
  logEmitter,
  translateJobPhaseLog,
  type LogEntry,
} from '@nosana/common';

import {
  JOB_RUNTIME_LOG_ENTRY_MARK,
  type JobRuntimeConsole,
} from '../host/contract.js';
import type { LogType } from '../taskManager/types.js';
import { TaskManagerRegistry } from '../taskManager/TaskManagerRegistry.js';
import type { LogStream, RuntimeLogEntry } from './streams.js';

type PhaseType = 'process' | 'success' | 'info' | 'error';

const COLOR: Record<PhaseType, (text: string) => string> = {
  process: chalk.cyan,
  info: chalk.cyan,
  success: chalk.green,
  error: chalk.red,
};

/**
 * The sidecar's counterpart of the node's NodeLog, for its one job: the
 * logging proxy's traces of the job's phases (its pulls and downloads and
 * their progress among them) become `/log` entries and `system` lines in `/flog`, and the phase lines go to the
 * console, which is the container's log. With an `entries` console every
 * entry goes there instead, whole, for `nosana node run` to render.
 */
export class RuntimeLog {
  private readonly onLog = (data: LogEntry) => this.process(data);

  constructor(
    private readonly job: string,
    private readonly stream: LogStream,
    private readonly consoleOutput: JobRuntimeConsole = 'text',
  ) {
    logEmitter.on('log', this.onLog);
  }

  close(): void {
    logEmitter.off('log', this.onLog);
  }

  /** A phase of the job's own lifecycle (resolving, validating, publishing). */
  phase(type: PhaseType, message: string): void {
    this.push({
      job: this.job,
      method: 'JobRuntime.phase',
      type,
      log: COLOR[type](message),
      timestamp: Date.now(),
      ...(type === 'process'
        ? { pending: { isPending: true, expecting: 'JobRuntime.phase' } }
        : {}),
    });
    this.addFlog(type === 'error' ? 'error' : 'info', message);
    if (this.consoleOutput === 'text') {
      (type === 'error' ? console.error : console.log)(message);
    }
  }

  private process(data: LogEntry): void {
    const translated = translateJobPhaseLog(data);
    if (!translated) return;

    for (const entry of translated.entries) {
      this.push({ ...entry, job: this.job });
      // Phase lines go to a text console; workload stdout ('log') and the
      // empty-bodied progress frames do not.
      if (this.consoleOutput === 'text' && entry.log && entry.type !== 'log') {
        console.log(entry.log);
      }
    }
    for (const flog of translated.flogs) {
      this.addFlog(flog.type, flog.message);
    }
  }

  /** Into `/log`, and onto an `entries` console as one marked line. */
  private push(entry: RuntimeLogEntry): void {
    this.stream.push(entry);
    if (this.consoleOutput === 'entries') {
      process.stdout.write(`${JOB_RUNTIME_LOG_ENTRY_MARK}${JSON.stringify(entry)}\n`);
    }
  }

  /** The node's NodeLog.addFlog: a `system` line in the task's `/flog`. */
  private addFlog(
    type: LogType,
    message: string | { type: string; payload?: unknown },
  ): void {
    TaskManagerRegistry.getInstance().get(this.job)?.addlog({
      opId: 'system',
      group: 'system',
      type,
      timestamp: Date.now(),
      message,
    });
  }
}
