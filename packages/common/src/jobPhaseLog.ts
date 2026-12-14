import chalk from 'chalk';

import type { LogEntry } from './loggingProxy.js';

/**
 * Turns the logging proxy's method traces for the phases a job goes through
 * (image pulls and their progress, resource downloads, network and container
 * lifecycle, workload stdout) into the entries of the job's `/log` stream and
 * its `system` lines in `/flog`.
 *
 * The node's NodeLog and the job runtime sidecar both run it, so a job's log
 * reads the same whichever process did the work: the node pulls images and
 * fetches resources for the sidecar, which replays those traces into its own
 * log. Classes not handled here return `null`.
 */

/** One `/log` stream entry, minus `job`: each consumer stamps its own. */
export interface JobPhaseLogEntry {
  log: string;
  method: string;
  type: string;
  pending?: { isPending: boolean; expecting: string | undefined };
  timestamp: number;
  payload?: any;
}

/** A `system` line for the job's `/flog` stream (TaskManager.addlog). */
export interface JobPhaseFlogEntry {
  type: 'info' | 'error';
  message: string | { type: string; payload?: unknown };
}

export interface JobPhaseLogTranslation {
  entries: JobPhaseLogEntry[];
  flogs: JobPhaseFlogEntry[];
}

class TranslationBuilder {
  entries: JobPhaseLogEntry[] = [];
  flogs: JobPhaseFlogEntry[] = [];

  constructor(private readonly data: LogEntry) {}

  entry(
    type: string,
    log: string,
    extra?: { payload?: any; pending?: boolean },
  ): void {
    this.entries.push({
      log,
      method: `${this.data.class}.${this.data.method}`,
      type,
      timestamp: Date.now(),
      ...(extra?.payload !== undefined ? { payload: extra.payload } : {}),
      ...(extra?.pending
        ? {
            pending: {
              isPending: true,
              expecting: `${this.data.class}.${this.data.method}`,
            },
          }
        : {}),
    });
  }

  flog(
    type: JobPhaseFlogEntry['type'],
    message: JobPhaseFlogEntry['message'],
  ): void {
    this.flogs.push({ type, message });
  }

  result(): JobPhaseLogTranslation | null {
    return this.entries.length || this.flogs.length
      ? { entries: this.entries, flogs: this.flogs }
      : null;
  }
}

export function translateJobPhaseLog(
  data: LogEntry,
): JobPhaseLogTranslation | null {
  const t = new TranslationBuilder(data);

  switch (data.class) {
    case 'DockerContainerOrchestration':
    case 'PodmanContainerOrchestration':
      translateContainerOrchestration(data, t);
      break;
    case 'MultiProgressBarReporter':
      translateMultiProgressBar(data, t);
      break;
    case 'ProgressBarReporter':
      translateProgressBar(data, t);
      break;
    case 'ResourceManager':
      translateResourceManager(data, t);
      break;
    case 'NodeRepository':
    case 'FlowStore':
      if (data.method === 'displayLog' && data.type === 'call') {
        // Workload stdout.
        t.entry('log', data.arguments[0]);
      }
      break;
  }

  return t.result();
}

/** What each phase is called when it starts, ends and fails. */
type PhaseVerbs = { start: string; done: string; failed: string };

/**
 * A pending `process` line on call and a `success` line on return, both
 * mirrored into the flog. A rejection reaches the proxy as its own `error`
 * entry, never as a `return` carrying one, so that is where a failure line
 * comes from, with the cause.
 */
function phase(
  data: LogEntry,
  t: TranslationBuilder,
  verbs: PhaseVerbs,
  subject: string,
): void {
  const colored = (verb: string) => `${verb} ${chalk.bold(subject)}`;
  const plain = (verb: string) => `${verb} ${subject}`;

  if (data.type === 'call') {
    t.entry('process', chalk.cyan(colored(verbs.start)), { pending: true });
    t.flog('info', plain(verbs.start));
  }
  if (data.type === 'return') {
    t.entry('success', chalk.green(colored(verbs.done)));
    t.flog('info', plain(verbs.done));
  }
  if (data.type === 'error') {
    const reason = scrubLogSecrets(describeError(data.error));
    const because = reason ? `: ${reason}` : '';
    t.entry('error', chalk.red(colored(verbs.failed)) + because);
    t.flog('error', plain(verbs.failed) + because);
  }
}

function scrubLogSecrets(text: string): string {
  return text
    .replace(/RCLONE_(?:CONFIG_REMOTE|RC)_[A-Z0-9_]+=[^\s,'"]+/gi, 'RCLONE_[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@'"]+:[^/\s@'"]+@/gi, '$1[REDACTED]@')
    .replace(/(Authorization:\s*(?:AWS4-HMAC-SHA256|AWS|Bearer|Basic)\s+)[^\r\n]+/gi, '$1[REDACTED]');
}

/**
 * An error as the one line a reader needs: its message, whatever was thrown
 * (an Error, an object carrying a message, a string), '' for nothing.
 */
export function describeError(error: unknown): string {
  if (error === undefined || error === null) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && typeof (error as any).message === 'string') {
    return (error as any).message;
  }
  return typeof error === 'object' ? JSON.stringify(error) : String(error);
}

const PHASES: Record<string, { verbs: PhaseVerbs; subject: (data: LogEntry) => string }> = {
  pullImage: {
    verbs: { start: 'Pulling image', done: 'Pulled image', failed: 'Error pulling image' },
    subject: (data) => data.arguments[0],
  },
  createNetwork: {
    verbs: { start: 'Creating network', done: 'Created network', failed: 'Error creating network' },
    subject: (data) => data.arguments[0],
  },
  runContainer: {
    verbs: { start: 'Starting container', done: 'Running container', failed: 'Error starting container' },
    subject: (data) => data.arguments[0]?.Image,
  },
  runFlowContainer: {
    verbs: { start: 'Starting container', done: 'Running container', failed: 'Error starting container' },
    subject: (data) => data.arguments[0],
  },
};

function translateContainerOrchestration(
  data: LogEntry,
  t: TranslationBuilder,
): void {
  const known = PHASES[data.method];
  if (known) phase(data, t, known.verbs, known.subject(data));
}

/** Image pull progress (the pull's per-layer bars). */
function translateMultiProgressBar(data: LogEntry, t: TranslationBuilder): void {
  if (data.type !== 'call') return;

  if (data.method === 'start') {
    t.entry('stop', chalk.cyan(data.arguments[0]));
    t.entry('multi-process-bar-start', '', {
      payload: { optProgressBar: data.arguments[1] },
    });
    t.flog('info', {
      type: 'multi-process-bar-start',
      payload: { optProgressBar: data.arguments[1] },
    });
  }

  if (data.method === 'update') {
    t.entry('multi-process-bar-update', '', {
      payload: { event: data.arguments[0] },
    });
    t.flog('info', {
      type: 'multi-process-bar-update',
      payload: { event: data.arguments[0] },
    });
  }

  if (data.method === 'stop') {
    t.entry('multi-process-bar-stop', '');
    t.flog('info', { type: 'multi-process-bar-stop' });
  }
}

/** Resource (volume) download progress. */
function translateProgressBar(data: LogEntry, t: TranslationBuilder): void {
  if (data.type !== 'call') return;

  if (data.method === 'start') {
    const payload = {
      optProgressBar: data.arguments[1],
      total: data.arguments[2],
      startValue: data.arguments[3],
      payload: data.arguments[4],
      progressBarPreset: data.arguments[5],
    };
    t.entry('info', chalk.cyan(data.arguments[0]));
    t.entry('process-bar-start', '', { payload });
    t.flog('info', { type: 'process-bar-start', payload });
  }

  if (data.method === 'update') {
    const payload = { current: data.arguments[0], payload: data.arguments[1] };
    t.entry('process-bar-update', '', { payload });
    t.flog('info', { type: 'process-bar-update', payload });
  }

  if (data.method === 'stop') {
    t.entry('process-bar-stop', '');
    t.entry('info', chalk.cyan(data.arguments[0]));
    t.flog('info', { type: 'process-bar-stop' });
    t.flog('info', data.arguments[0]);
  }
}

function translateResourceManager(data: LogEntry, t: TranslationBuilder): void {
  if (data.method === 'fetchMarketRequiredResources') {
    if (data.type === 'call') {
      t.entry('info', chalk.cyan('Fetching market required resources'));
    }
    if (data.type === 'return') {
      t.entry(
        'success',
        chalk.green('Fetching market required resources successful'),
      );
    }
    if (data.type === 'error') {
      t.entry('error', chalk.red('Fetching market required resources failed'));
    }
  }

  if (data.method === 'getResourceVolumes') {
    if (data.type === 'error') {
      t.entry('error', chalk.red(`${describeError(data.error)}`));
      return;
    }

    const urls = (data.arguments[0] ?? [])
      .map((item: { url?: string }) => item.url)
      .filter((url: string | undefined) => url)
      .join(', ');
    if (data.type === 'call') {
      t.entry('info', chalk.cyan(`Downloading resource ${urls}`));
    }
    if (data.type === 'return') {
      t.entry('success', chalk.green(`Downloaded resource ${urls}`));
    }
  }
}
