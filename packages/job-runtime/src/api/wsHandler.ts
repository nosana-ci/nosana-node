import WebSocket from 'ws';

import { JOB_RUNTIME_WS_PATHS } from './paths.js';
import { ALL_JOB_RUNTIME_GROUPS } from './router.js';
import {
  JobRuntimeDeps,
  JobRuntimeGroup,
  JobRuntimeGroupOptions,
  TaskLog,
  WSBody,
} from './types.js';
import { verifyWSJobOwnerSignature } from './middlewares/verifyWSSignatures.js';
import { wssTerminalRoute } from './terminal/terminalBridge.js';

/**
 * The lines of history a `/flog` client gets when it doesn't ask for a
 * number. A service that has run for hours has more log than a viewer can
 * use, and every line costs a frame, so the recent end is sent and the rest
 * is left to `since`.
 */
const DEFAULT_REPLAY_LIMIT = 5000;

/** Which route group each WS path belongs to. */
const WS_PATH_GROUPS: Record<string, JobRuntimeGroup> = {
  [JOB_RUNTIME_WS_PATHS.log]: 'engine',
  [JOB_RUNTIME_WS_PATHS.status]: 'engine',
  [JOB_RUNTIME_WS_PATHS.flowLog]: 'runtime',
  [JOB_RUNTIME_WS_PATHS.terminal]: 'runtime',
};

/** WS `/log`: the host's per-job log stream. */
function wssLogRoute(deps: JobRuntimeDeps) {
  return (ws: WebSocket, _: string, { jobAddress }: WSBody) => {
    if (!deps.logStream) {
      ws.close(1011, 'log streaming unavailable');
      return;
    }
    deps.logStream.subscribe(ws, jobAddress);
  };
}

/** WS `/flog`: the task (container) log stream, with history replay. */
function wssTaskManagerLogRoute(deps: JobRuntimeDeps) {
  return async (
    ws: WebSocket,
    _: string,
    { jobAddress, group, opId, type, since, limit }: WSBody,
  ) => {
    const deadline = Date.now() + 30_000;
    let task = deps.tasks.get(jobAddress);

    // A run is visible on-chain before the host has finished loading the job
    // definition and registering its TaskManager. Keep the authenticated
    // socket open during that short startup window instead of forcing clients
    // to race it.
    while (
      !task &&
      Date.now() < deadline &&
      ws.readyState === WebSocket.OPEN
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      task = deps.tasks.get(jobAddress);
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

    // Historical logs are replayed before the socket returns to the event
    // loop, so a live line can never land among them.
    let logs = opId
      ? task.getLogsByOp(opId, cap)
      : group
        ? task.getLogsByGroup(group, cap)
        : task.getAllLogs(cap);

    // `cap` took the newest lines first, so this can only trim that window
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
  };
}

/** WS `/status`: the per-job state stream. */
function wssStatusRoute(deps: JobRuntimeDeps) {
  return (ws: WebSocket, _: string, { jobAddress }: WSBody) => {
    if (!deps.stateStream) {
      ws.close(1011, 'state streaming unavailable');
      return;
    }
    deps.stateStream.subscribe(ws, jobAddress);
  };
}

/**
 * The job API's WebSocket protocol, as a `wss.on('connection')` handler: the
 * client sends `{path, header, body}` where `body.jobAddress` names the job
 * and `header` carries the owner's signature, then the socket becomes the
 * subscribed stream. Paths outside the served route groups (default: both)
 * are refused like unknown ones.
 */
export function createJobRuntimeWsConnectionHandler(
  deps: JobRuntimeDeps,
  { groups = ALL_JOB_RUNTIME_GROUPS }: JobRuntimeGroupOptions = {},
): (ws: WebSocket) => void {
  const log = wssLogRoute(deps);
  const flowLog = wssTaskManagerLogRoute(deps);
  const status = wssStatusRoute(deps);

  return (ws: WebSocket) => {
    let keepAliveInterval: NodeJS.Timeout | undefined;
    let terminalActive = false;

    ws.on('message', async (message) => {
      // Once a terminal session has taken over the socket, the terminal
      // route owns all subsequent frames (stdin/resize), so skip the generic
      // JSON dispatch for them.
      if (terminalActive) return;

      try {
        const { path, header, body } = JSON.parse(message.toString());

        // One per connection: a client sending many frames must not leave
        // an interval behind for each.
        keepAliveInterval ??= setInterval(() => {
          ws.ping();
        }, 30000);

        switch (groups.includes(WS_PATH_GROUPS[path]) ? path : undefined) {
          case JOB_RUNTIME_WS_PATHS.log:
            await verifyWSJobOwnerSignature(deps, ws, header, body, log);
            break;
          case JOB_RUNTIME_WS_PATHS.flowLog:
            await verifyWSJobOwnerSignature(deps, ws, header, body, flowLog);
            break;
          case JOB_RUNTIME_WS_PATHS.status:
            await verifyWSJobOwnerSignature(deps, ws, header, body, status);
            break;
          case JOB_RUNTIME_WS_PATHS.terminal:
            terminalActive = true;
            await wssTerminalRoute(deps, ws, body);
            break;
          default:
            ws.close(3003, 'Invalid Path');
            break;
        }
      } catch (err) {
        ws.close(1011, 'Internal Server Error');
      }
    });

    ws.on('close', () => {
      if (keepAliveInterval) {
        clearInterval(keepAliveInterval);
      }

      deps.logStream?.unsubscribe(ws);
      deps.stateStream?.unsubscribe(ws);
    });
  };
}
