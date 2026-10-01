import WebSocket from 'ws';
import { sleep } from '@nosana/sdk';
import { logStreaming } from '../../../../monitoring/streaming/LogStreamer.js';
import { getSDK } from '../../../../sdk/index.js';
import { TaskManagerRegistry } from '../../../task/TaskManagerRegistry.js';
import { TaskLog } from '../../../task/TaskManager.js';

/**
 * Lines of history a client gets when it doesn't ask for a number. A service
 * that has run for hours has more log than a viewer can use, and every line
 * costs a frame, so the recent end is sent and the rest is left to `since`.
 */
const DEFAULT_REPLAY_LIMIT = 5000;

/**
 * this is for log streaming, this is going to be used by the basic job poster
 * just to show that clients logs, both from the node and the container
 */
export async function wssLogRoute(
  ws: WebSocket,
  _: string,
  { jobAddress }: { jobAddress: string },
) {
  const sdk = getSDK();
  const walletAddress = sdk.solana.wallet.toString();

  logStreaming(walletAddress).subscribe(ws, jobAddress);
}

export async function wssTaskManagerLogRoute(
  ws: WebSocket,
  _: string,
  {
    jobAddress,
    group,
    opId,
    type,
    since,
    limit,
  }: {
    jobAddress: string;
    group?: string;
    opId?: string;
    type?: string;
    /** Only logs written after this epoch-millisecond mark. */
    since?: number;
    limit?: number;
  },
) {
  const registry = TaskManagerRegistry.getInstance();
  const deadline = Date.now() + 30_000;
  let task = registry.get(jobAddress);

  // A run is visible on-chain before the node has finished loading the job
  // definition and registering its TaskManager. Keep the authenticated socket
  // open during that short startup window instead of forcing clients to race it.
  while (!task && Date.now() < deadline && ws.readyState === WebSocket.OPEN) {
    await sleep(0.25);
    task = registry.get(jobAddress);
  }

  if (!task) return ws.close(1008, 'Invalid job address');

  task.subscribe(ws, (log: TaskLog) => {
    return (
      (!group || log.group === group) &&
      (!opId || log.opId === opId) &&
      (!type || log.type === type)
    );
  });

  const cap =
    typeof limit === 'number' && isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : DEFAULT_REPLAY_LIMIT;

  // Historical logs are replayed before the socket returns to the event loop,
  // so a live line can never land among them.
  let logs = opId
    ? task.getLogsByOp(opId, cap)
    : group
    ? task.getLogsByGroup(group, cap)
    : task.getAllLogs(cap);

  // `cap` already took the newest lines, so this can only trim that window
  // further — never reach past it for more.
  if (typeof since === 'number' && isFinite(since)) {
    logs = logs.filter((log) => log.timestamp > since);
  }

  for (const log of logs) {
    try {
      ws.send(JSON.stringify({ path: 'flog', data: JSON.stringify(log) }));
    } catch {
      // The client may disconnect while historical logs are being replayed.
    }
  }
}
