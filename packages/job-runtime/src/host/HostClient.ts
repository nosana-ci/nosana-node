import http from 'http';

import type { StopReason } from '../taskManager/stopReasons.js';
import {
  JOB_RUNTIME_HOST_PATHS,
  type SignAuthResponse,
  type StopRequest,
} from './contract.js';
import { abortError, retry, sleep } from '../utils/abort.js';

/** How long the sidecar keeps trying a node that does not answer (a restart). */
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_RETRY_ATTEMPTS = 120;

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

  constructor(
    private readonly socketPath: string,
    options: { retryDelayMs?: number; retryAttempts?: number } = {},
  ) {
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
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
  private retry<T>(attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return retry(attempt, {
      attempts: this.retryAttempts,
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
