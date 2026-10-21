import type WebSocket from 'ws';
import type { JobPhaseLogEntry } from '@nosana/common';

import type { FlowReader, StreamSource } from '../api/types.js';

/**
 * The job API's WS streams for the one job the sidecar runs. On the node they
 * are fed by its NodeLog and NodeState; here `/log` streams the job's phase
 * entries (RuntimeLog) and `/status` the flow's status, in the node's frames.
 */

/** One `/log` entry, stamped with its job like the node's. */
export type RuntimeLogEntry = JobPhaseLogEntry & { job: string };

/**
 * Bound on the replay history. A cold multi-GB image pull emits tens of
 * thousands of progress frames; what a late subscriber replays is capped,
 * live frames are never dropped.
 */
const LOG_HISTORY_LIMIT = 10_000;

/** `/log`: the node's LogStreamer frames (`{data: <entry JSON>, path: 'log'}`). */
export class LogStream implements StreamSource {
  private clients = new Set<WebSocket>();
  /** The frames sent so far, as sent. */
  private history: string[] = [];

  constructor(private readonly job: string) {}

  push(entry: RuntimeLogEntry): void {
    const frame = JSON.stringify({ data: JSON.stringify(entry), path: 'log' });
    this.history.push(frame);
    if (this.history.length > LOG_HISTORY_LIMIT) {
      this.history.shift();
    }
    for (const ws of this.clients) {
      try {
        ws.send(frame);
      } catch {}
    }
  }

  subscribe(ws: WebSocket, jobId: string): void {
    if (jobId !== this.job) {
      ws.close(1008, 'Invalid job address');
      return;
    }

    for (const frame of this.history) {
      try {
        ws.send(frame);
      } catch {}
    }
    this.clients.add(ws);
  }

  unsubscribe(ws: WebSocket): void {
    this.clients.delete(ws);
  }
}

const STATE_POLL_MS = 1000;

/** `/status`: the flow's status whenever it changes, in the node's StateStreamer frames. */
export class StateStream implements StreamSource {
  private timers = new Map<WebSocket, NodeJS.Timeout>();
  private index = 0;

  constructor(private readonly flows: FlowReader) {}

  subscribe(ws: WebSocket, jobId: string): void {
    let lastStatus: string | undefined;

    const push = () => {
      const state = this.flows.getFlowState(jobId);
      if (!state || state.status === lastStatus) return;
      lastStatus = state.status;

      const stateMessage = JSON.stringify({
        status: state.status,
        state: { job: jobId, status: state.status },
        timestamp: Date.now(),
        index: this.index++,
      });

      try {
        ws.send(JSON.stringify({ data: stateMessage, path: 'state' }));
      } catch {}
    };

    push();
    this.timers.set(ws, setInterval(push, STATE_POLL_MS));
    ws.on('close', () => this.unsubscribe(ws));
  }

  unsubscribe(ws: WebSocket): void {
    const timer = this.timers.get(ws);
    if (timer) clearInterval(timer);
    this.timers.delete(ws);
  }
}
