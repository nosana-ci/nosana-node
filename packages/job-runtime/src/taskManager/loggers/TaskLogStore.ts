import type WebSocket from 'ws';

import type { TaskLog } from '../types.js';

/**
 * Per-operation replay buffer. A long-running service logs for as long as it
 * runs, so this is a memory bound, not a history: the full log of a finished
 * job is read back from its results, not from here.
 */
const MAX_LOGS_PER_OP = 20000;

/**
 * Dropping one line per push once at the cap moves the whole buffer each time,
 * so room is made in blocks instead.
 */
const TRIM_BLOCK = 2000;

type LogCursor = { buffer: TaskLog[]; at: number };

function pickNewestCursor(
  cursors: LogCursor[],
): { cursor: LogCursor; entry: TaskLog } | undefined {
  let best: { cursor: LogCursor; entry: TaskLog } | undefined;

  for (const cursor of cursors) {
    if (cursor.at < 0) continue;
    const entry = cursor.buffer[cursor.at];
    if (!entry) continue;
    if (!best || entry.timestamp > best.entry.timestamp) {
      best = { cursor, entry };
    }
  }

  return best;
}

/**
 * Each buffer holds one operation's logs in the order they were written, so a
 * read spanning operations has to interleave the buffers rather than join them
 * end to end. Walking back from the newest of each costs the length of the
 * answer rather than the length of the history, and strictly increasing
 * timestamps order them across buffers.
 */
export function mergeRecentLogs(
  buffers: TaskLog[][],
  limit: number,
  match?: (log: TaskLog) => boolean,
): TaskLog[] {
  const cursors: LogCursor[] = buffers.map((buffer) => ({
    buffer,
    at: buffer.length - 1,
  }));
  const merged: TaskLog[] = [];

  while (merged.length < limit) {
    const next = pickNewestCursor(cursors);
    if (!next) break;

    next.cursor.at--;
    if (!match || match(next.entry)) merged.push(next.entry);
  }

  return merged.reverse();
}

/**
 * Job-scoped `/flog` buffer and WebSocket subscriber hub, mirroring `LogStream`
 * and `StateStream`. Lives across mid-job definition updates so active log
 * subscribers stay connected without transferring listeners or retaining old
 * `TaskManager` instances.
 */
export class TaskLogStore {
  public readonly opLogBuffers = new Map<string, TaskLog[]>();
  private readonly subscribers = new Map<WebSocket, (log: TaskLog) => boolean>();
  private lastTimestamp = 0;

  public addLog(log: TaskLog): void {
    if (
      typeof log.timestamp !== 'number' ||
      !isFinite(log.timestamp) ||
      log.timestamp <= this.lastTimestamp
    ) {
      log.timestamp = this.lastTimestamp + 1;
    }
    this.lastTimestamp = log.timestamp;

    let buffer = this.opLogBuffers.get(log.opId);
    if (!buffer) {
      buffer = [];
      this.opLogBuffers.set(log.opId, buffer);
    }

    buffer.push(log);
    if (buffer.length > MAX_LOGS_PER_OP + TRIM_BLOCK) {
      buffer.splice(0, buffer.length - MAX_LOGS_PER_OP);
    }

    for (const [ws, matcher] of this.subscribers) {
      if (matcher(log)) {
        try {
          ws.send(JSON.stringify({ path: 'flog', data: JSON.stringify(log) }));
        } catch {
          // Client may have disconnected mid-send.
        }
      }
    }
  }

  public getLogsByOp(opId: string, limit = Infinity): TaskLog[] {
    const buffer = this.opLogBuffers.get(opId) ?? [];
    return buffer.length > limit ? buffer.slice(-limit) : buffer;
  }

  public getLogsByGroup(group: string, limit = Infinity): TaskLog[] {
    return mergeRecentLogs(
      Array.from(this.opLogBuffers.values()),
      limit,
      (log) => log.group === group,
    );
  }

  public getAllLogs(limit = Infinity): TaskLog[] {
    const buffers = Array.from(this.opLogBuffers.values());
    const only = buffers.length === 1 ? buffers[0] : undefined;
    if (only) return only.length > limit ? only.slice(-limit) : only;

    return mergeRecentLogs(buffers, limit);
  }

  public subscribe(ws: WebSocket, matcher: (log: TaskLog) => boolean): void {
    const alreadySubscribed = this.subscribers.has(ws);
    this.subscribers.set(ws, matcher);

    if (!alreadySubscribed) {
      ws.once('close', () => {
        this.unsubscribe(ws);
      });
    }
  }

  public unsubscribe(ws: WebSocket): void {
    this.subscribers.delete(ws);
  }
}
