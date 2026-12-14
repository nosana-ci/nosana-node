import type { Container, ContainerInspectInfo } from 'dockerode';
import type { RequiredResource } from '@nosana/kit';
import { formatTime } from '@nosana/common';

import { extractLogsAndResultsFromLogBuffer } from './helpers/extractLogsAndResultsFromLogBuffer.js';

/**
 * Renders the runtime state that says why the download stopped, for inclusion in
 * the error message. A process that is killed rather than failing logs nothing,
 * so this is the only evidence of an OOM; a container the runtime could not
 * create or start logs nothing either, and `State.Error` is Docker's only
 * account of that. The run duration separates a download that died on contact
 * from one the network dropped an hour in.
 *
 * Optional because the caller inspects on a best-effort basis; the fields
 * themselves are always present when it succeeds.
 */
export function describeContainerState(
  state?: ContainerInspectInfo['State'],
): string {
  if (!state) return '';

  const parts = [
    `exitCode: ${state.ExitCode}`,
    `OOMKilled: ${state.OOMKilled}`,
  ];

  if (state.Error) {
    parts.push(`error: ${state.Error}`);
  }

  const started = Date.parse(state.StartedAt);
  const finished = Date.parse(state.FinishedAt);

  // Docker reports a container that never started or never finished with the
  // zero timestamp "0001-01-01T00:00:00Z"; a duration across one is noise.
  if (started > 0 && finished >= started) {
    parts.push(`ran for ${formatTime((finished - started) / 1000)}`);
  }

  return ` [${parts.join(', ')}]`;
}

/**
 * The reasons the resource manager gave for failing, if it gave any.
 *
 * It reports failures as a JSON line on stderr — `{"event":"error","message":
 * "..."}` — from every service it implements, then exits non-zero. Parallel
 * download workers can each report their own failure before the run dies, so
 * every such line is collected, in the order logged; the last is the one the
 * run gave up on.
 */
export function findReportedErrors(logs: { log?: string }[]): string[] {
  const messages: string[] = [];

  for (const log of logs) {
    if (log.log?.includes('{"event":"error"')) {
      try {
        const parsed = JSON.parse(log.log.slice(log.log.indexOf('{')));
        if (typeof parsed.message === 'string') messages.push(parsed.message);
      } catch {
        // Ignore malformed log lines.
      }
    }
  }

  return messages;
}

/**
 * The fallback reason for a container that died without reporting through the
 * envelope — a crash before the handlers install, or output lost to the kill.
 * The raw stderr tail is the only account left of what happened, so the last
 * few lines ride along rather than being discarded.
 */
export function describeUnreportedExit(
  logs: { log?: string }[],
  statusCode: number,
): string {
  const tail = logs
    .map((entry) => entry.log?.trim())
    .filter((line): line is string => !!line)
    .slice(-3)
    .join(' | ')
    .slice(-400);

  return `no reason reported (exit code ${statusCode})${
    tail ? `; stderr tail: ${tail}` : ''
  }`;
}

/**
 * A download that failed. `reported` holds every reason the resource manager
 * gave, oldest first (parallel download workers can each report their own);
 * the message quotes only the last. The job's runtime records each as an op
 * error.
 */
export class ResourceDownloadError extends Error {
  constructor(
    message: string,
    public readonly reported: string[],
  ) {
    super(message);
    this.name = 'ResourceDownloadError';
  }
}

/**
 * A resource rendered for an error message. Resources carry credentials (`IAM`,
 * HF `accessToken`), and errors reach the logs and the support channel, so
 * those fields are replaced rather than reported.
 */
export function describeResource(resource: RequiredResource): string {
  return JSON.stringify(resource, (key, value) =>
    key === 'IAM' || key === 'accessToken' ? '[hidden]' : value,
  );
}

/**
 * Inspects a resource-manager container that exited non-zero and builds a
 * `ResourceDownloadError` carrying every reported failure and the runtime state.
 */
export async function buildDownloadError(
  container: Pick<Container, 'logs' | 'inspect'>,
  name: string,
  statusCode: number,
): Promise<ResourceDownloadError> {
  const errorBuffer = await container.logs({
    follow: false,
    stdout: false,
    stderr: true,
    tail: 24999,
    timestamps: true,
  });
  const { logs } = extractLogsAndResultsFromLogBuffer(errorBuffer, undefined);
  const state = await container
    .inspect()
    .then(({ State }) => State)
    .catch(() => undefined);
  const reported = findReportedErrors(logs);
  const reason = reported.at(-1) ?? describeUnreportedExit(logs, statusCode);
  return new ResourceDownloadError(
    `resource download failed for ${name}: ${reason}${describeContainerState(state)}`,
    reported,
  );
}
