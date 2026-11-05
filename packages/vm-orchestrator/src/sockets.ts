import net from 'net';

import { QmpClient } from './QmpClient.js';
import { sleep } from './util.js';
import type { WorkDirPaths } from './workDirs.js';

/** Attempts (and the delay between them) at a QEMU socket while QEMU comes up. */
const CONNECT_RETRIES = 50;
const CONNECT_RETRY_DELAY_MS = 100;

/** A VM's QMP control and serial console connections. */
export interface VmConnection {
  qmp: QmpClient;
  serial: net.Socket;
}

/** How a VM's sockets are connected; injectable for tests. */
export interface VmSocketConnectors {
  connectQmp: (socketPath: string) => Promise<QmpClient>;
  connectSerial: (socketPath: string) => Promise<net.Socket>;
}

/** Connect a VM's QMP and serial console sockets. */
export async function connectVmSockets(
  connectors: VmSocketConnectors,
  paths: Pick<WorkDirPaths, 'qmpSocket' | 'serialSocket'>,
): Promise<VmConnection> {
  const [qmp, serial] = await Promise.all([
    connectors.connectQmp(paths.qmpSocket),
    connectors.connectSerial(paths.serialSocket),
  ]);
  return { qmp, serial };
}

/** Ask the OS for a free TCP port by binding to 0 and releasing it. */
export function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Connect QEMU's QMP control socket, retrying while QEMU has not made it yet. */
export function connectQmpWithRetry(socketPath: string): Promise<QmpClient> {
  return connectWithRetry(async () => {
    const client = new QmpClient();
    await client.connect(socketPath);
    return client;
  });
}

/** Connect QEMU's serial console socket, retrying while QEMU has not made it yet. */
export function connectSerialWithRetry(socketPath: string): Promise<net.Socket> {
  return connectWithRetry(() => connectUnixSocket(socketPath));
}

async function connectWithRetry<T>(attempt: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i <= CONNECT_RETRIES; i++) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
      await sleep(CONNECT_RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

function connectUnixSocket(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}
