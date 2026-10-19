import WebSocket from 'ws';

import type { TaskLog } from '../types.js';

/**
 * COPY of src/NodeManager/node/task/loggers/logManager.ts (addLog, the
 * per-op buffers, mergeRecent, getLogsBy*, subscribe/unsubscribe), turned
 * into a class because the sidecar has no TaskManager to bind it to. The
 * package never imports from the node.
 */

/**
 * Per-operation replay buffer. A long-running service logs for as long as it
 * runs, so this is a memory bound, not a history.
 */
const MAX_LOGS_PER_OP = 20000;

/**
 * Dropping one line per push once at the cap moves the whole buffer each time,
 * so room is made in blocks instead.
 */
const TRIM_BLOCK = 2000;

/**
 * Each buffer holds one operation's logs in the order they were written, so a
 * read spanning operations has to interleave the buffers rather than join them
 * end to end. Walking back from the newest of each costs the length of the
 * answer rather than the length of the history, and `add` giving every log a
 * unique, increasing timestamp is what orders them.
 */
function mergeRecent(
  buffers: TaskLog[][],
  limit: number,
  match?: (log: TaskLog) => boolean,
): TaskLog[] {
  // One cursor per buffer, each starting at that buffer's newest log.
  const cursors = buffers.map((buffer) => ({ buffer, at: buffer.length - 1 }));
  const merged: TaskLog[] = [];

  while (merged.length < limit) {
    let from: (typeof cursors)[number] | undefined;
    let newest: TaskLog | undefined;

    for (const cursor of cursors) {
      const candidate = cursor.at < 0 ? undefined : cursor.buffer[cursor.at];
      if (!candidate) continue;
      if (!newest || candidate.timestamp > newest.timestamp) {
        newest = candidate;
        from = cursor;
      }
    }
    if (!from || !newest) break;

    from.at--;
    if (!match || match(newest)) merged.push(newest);
  }

  return merged.reverse();
}

export class LogBuffer {
  private opLogBuffers = new Map<string, TaskLog[]>();
  private subscribers = new Set<WebSocket>();
  private logMatchers = new Map<WebSocket, (log: TaskLog) => boolean>();
  // Ensure strictly increasing timestamps to avoid mis-ordered logs.
  private lastTimestamp = 0;

  add(log: TaskLog): void {
    const prev = this.lastTimestamp;
    if (typeof log.timestamp !== 'number' || !isFinite(log.timestamp)) {
      log.timestamp = prev + 1;
    } else if (log.timestamp <= prev) {
      log.timestamp = prev + 1;
    }
    this.lastTimestamp = log.timestamp;

    if (!this.opLogBuffers.has(log.opId)) {
      this.opLogBuffers.set(log.opId, []);
    }

    const buffer = this.opLogBuffers.get(log.opId)!;
    buffer.push(log);
    if (buffer.length > MAX_LOGS_PER_OP + TRIM_BLOCK) {
      buffer.splice(0, buffer.length - MAX_LOGS_PER_OP);
    }

    for (const ws of this.subscribers) {
      const matcher = this.logMatchers.get(ws);
      if (matcher && matcher(log)) {
        try {
          ws.send(JSON.stringify({ path: 'flog', data: JSON.stringify(log) }));
        } catch (_) {
          // The client may have gone; it is unsubscribed on close.
        }
      }
    }
  }

  getLogsByOp(opId: string, limit = Infinity): TaskLog[] {
    const buffer = this.opLogBuffers.get(opId) || [];
    return buffer.length > limit ? buffer.slice(-limit) : buffer;
  }

  getLogsByGroup(group: string, limit = Infinity): TaskLog[] {
    return mergeRecent(
      Array.from(this.opLogBuffers.values()),
      limit,
      (log) => log.group === group,
    );
  }

  getAllLogs(limit = Infinity): TaskLog[] {
    const buffers = Array.from(this.opLogBuffers.values());

    // Nothing to interleave, so the buffer already is the answer.
    const only = buffers.length === 1 ? buffers[0] : undefined;
    if (only) return only.length > limit ? only.slice(-limit) : only;

    return mergeRecent(buffers, limit);
  }

  subscribe(ws: WebSocket, matcher: (log: TaskLog) => boolean): void {
    this.subscribers.add(ws);
    this.logMatchers.set(ws, matcher);

    ws.on('close', () => {
      this.unsubscribe(ws);
    });
  }

  unsubscribe(ws: WebSocket): void {
    this.subscribers.delete(ws);
    this.logMatchers.delete(ws);
  }
}
