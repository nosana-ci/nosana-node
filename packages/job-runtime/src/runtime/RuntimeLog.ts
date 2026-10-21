import chalk from 'chalk';
import {
  logEmitter,
  translateJobPhaseLog,
  type LogEntry,
} from '@nosana/common';

import type { LogType } from '../taskManager/types.js';
import { TaskManagerRegistry } from '../taskManager/TaskManagerRegistry.js';
import type { LogStream } from './streams.js';

type PhaseType = 'process' | 'success' | 'info' | 'error';

const COLOR: Record<PhaseType, (text: string) => string> = {
  process: chalk.cyan,
  info: chalk.cyan,
  success: chalk.green,
  error: chalk.red,
};

/**
 * The sidecar's counterpart of the node's NodeLog, for its one job: the
 * logging proxy's traces of the job's phases (the node's pull and download
 * progress among them, replayed from the job runtime socket) become `/log`
 * entries and `system` lines in `/flog`, and the phase lines go to the
 * console, which is the container's log.
 */
export class RuntimeLog {
  private readonly onLog = (data: LogEntry) => this.process(data);

  constructor(
    private readonly job: string,
    private readonly stream: LogStream,
  ) {
    logEmitter.on('log', this.onLog);
  }

  close(): void {
    logEmitter.off('log', this.onLog);
  }

  /** A phase of the job's own lifecycle (resolving, validating, publishing). */
  phase(type: PhaseType, message: string): void {
    this.stream.push({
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
    (type === 'error' ? console.error : console.log)(message);
  }

  private process(data: LogEntry): void {
    const translated = translateJobPhaseLog(data);
    if (!translated) return;

    for (const entry of translated.entries) {
      this.stream.push({ ...entry, job: this.job });
      // Phase lines go to the console; workload stdout ('log') and the
      // empty-bodied progress frames do not.
      if (entry.log && entry.type !== 'log') console.log(entry.log);
    }
    for (const flog of translated.flogs) {
      this.addFlog(flog.type, flog.message);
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
