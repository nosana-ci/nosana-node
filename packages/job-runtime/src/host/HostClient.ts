import http from 'http';

import type { StopReason } from '../taskManager/stopReasons.js';
import {
  JOB_RUNTIME_HOST_PATHS,
  type JobRuntimeErrorReport,
  type JobRuntimeStatus,
  type SignAuthResponse,
  type StopRequest,
} from './contract.js';
import { abortError, retry, sleep } from '../utils/abort.js';

/** How long the sidecar keeps trying a node that does not answer (a restart). */
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_RETRY_ATTEMPTS = 120;

/**
 * A status while the job runs is tried this often, for at most this long,
 * then dropped: the next one carries the job's state anyway, and a node that
 * hangs does not hold up the ones behind it.
 */
const STATUS_RETRY_ATTEMPTS = 3;
const STATUS_TIMEOUT_MS = 60_000;
const ERROR_REPORT_TIMEOUT_MS = 5_000;
/**
 * How long the last status, the result, is tried for: a node restarting
 * during the finish loses nothing, and one that never comes back cannot hold
 * the sidecar forever.
 */
const DEFAULT_FINAL_STATUS_TIMEOUT_MS = 30 * 60_000;

/** How the client retries; each defaults to the constant of its name. */
export interface HostClientOptions {
  /** How long to wait between tries of a node that does not answer. */
  retryDelayMs?: number;
  /** How many times a request the node does not answer is tried. */
  retryAttempts?: number;
  /** How long the last status, the result, is tried for. */
  finalStatusTimeoutMs?: number;
}

/** The node answered, with a failure: not something a retry fixes. */
export class HostRequestError extends Error {}

/**
 * The sidecar's side of the job runtime socket (see ./contract.ts). The node
 * may restart while the job runs, so a request that cannot reach it is
 * retried; one the node answered with a failure is not.
 */
export class HostClient {
  private readonly retryDelayMs: number;
  private readonly retryAttempts: number;
  private readonly finalStatusTimeoutMs: number;

  constructor(private readonly socketPath: string, options: HostClientOptions = {}) {
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
    this.finalStatusTimeoutMs = options.finalStatusTimeoutMs ?? DEFAULT_FINAL_STATUS_TIMEOUT_MS;
  }

  /** An authorization header the node signed for the job address. */
  async signAuth(signal?: AbortSignal): Promise<string> {
    const body = await this.retry(
      () => this.json<SignAuthResponse>('GET', JOB_RUNTIME_HOST_PATHS.signAuth),
      signal,
    );
    if (!body.authorization) {
      throw new HostRequestError('the node signed no authorization header');
    }
    return body.authorization;
  }

  /**
   * Hands the node the job's status, which it keeps in the job's directory.
   * One while the job runs is tried a few times, for up to a minute; the last
   * one, carrying the result, for up to 30 minutes. Either bound covers a
   * request the node never answers. Rejects when the node never took it, or
   * refused it.
   */
  async reportStatus(status: JobRuntimeStatus, signal?: AbortSignal): Promise<void> {
    const isFinal = status.result !== undefined;
    const timeoutMs = isFinal ? this.finalStatusTimeoutMs : STATUS_TIMEOUT_MS;
    const attempts = isFinal ? Infinity : STATUS_RETRY_ATTEMPTS;
    const bound = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    await this.retry(
      () => this.json('PUT', JOB_RUNTIME_HOST_PATHS.status, status, bound),
      bound,
      attempts,
    );
  }

  /**
   * Forwards a sanitized diagnostic error report to the node so it can publish
   * it to the host-manager errors API. Best effort: never throws or rejects so
   * an unreachable or older node never masks the primary job flow.
   */
  async reportError(report: JobRuntimeErrorReport): Promise<void> {
    try {
      await this.json(
        'POST',
        JOB_RUNTIME_HOST_PATHS.error,
        report,
        AbortSignal.timeout(ERROR_REPORT_TIMEOUT_MS),
      );
    } catch {
      // Best effort: reporting must never interfere with job execution or cleanup.
    }
  }

  /**
   * Resolves with the reason once the node wants the job stopped. Waits out a
   * node that is down for as long as it is down.
   */
  async waitForStop(signal?: AbortSignal): Promise<StopReason> {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      try {
        const { reason } = await this.json<StopRequest>(
          'GET',
          JOB_RUNTIME_HOST_PATHS.stop,
          undefined,
          signal,
        );
        return reason;
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        await sleep(this.retryDelayMs, signal);
      }
    }
  }

  /** Retries what could not reach the node; a node's own failure is final. */
  private retry<T>(
    attempt: () => Promise<T>,
    signal?: AbortSignal,
    attempts = this.retryAttempts,
  ): Promise<T> {
    return retry(attempt, {
      attempts,
      delayMs: this.retryDelayMs,
      signal,
      isFinal: (error) => error instanceof HostRequestError,
    });
  }

  private request(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          socketPath: this.socketPath,
          path,
          method,
          signal,
          // A connection of its own, closed after it. A large status can be
          // answered before its last write completes; on a pooled keep-alive
          // socket, a node closing the connection then fails that write where
          // no listener is left (an uncaught EPIPE). Here it reaches `req`.
          agent: false,
          headers: payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {},
        },
        resolve,
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  private async json<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.request(method, path, body, signal);
    let text = '';
    for await (const chunk of res) text += chunk;

    if ((res.statusCode ?? 500) >= 400) {
      let message = text || `HTTP ${res.statusCode}`;
      try {
        message = JSON.parse(text).error ?? message;
      } catch {}
      throw new HostRequestError(`${method} ${path}: ${message}`);
    }

    return (text ? JSON.parse(text) : undefined) as T;
  }
}
