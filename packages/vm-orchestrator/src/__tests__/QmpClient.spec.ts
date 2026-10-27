import { afterEach, describe, expect, it } from 'vitest';
import net from 'net';
import os from 'os';
import path from 'path';
import fs from 'fs';

import { QmpClient } from '../QmpClient.js';

interface FakeQmp {
  path: string;
  connection: () => net.Socket | undefined;
  close: () => Promise<void>;
}

/**
 * A fake QMP server: greets on connect, answers `qmp_capabilities`, replies to
 * `query-status`, and deliberately never answers `hang` (to exercise the
 * connection-closed rejection path).
 */
function startFakeQmp(
  name: string,
  opts: { failCapabilities?: boolean } = {},
): Promise<FakeQmp> {
  const sockPath = path.join(os.tmpdir(), `nos-qmp-${name}-${process.pid}.sock`);
  try {
    fs.unlinkSync(sockPath);
  } catch {
    /* not there yet */
  }

  let connection: net.Socket | undefined;
  const server = net.createServer((socket) => {
    connection = socket;
    socket.write(JSON.stringify({ QMP: { version: {}, capabilities: [] } }) + '\n');

    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.execute === 'qmp_capabilities') {
          socket.write(
            JSON.stringify(
              opts.failCapabilities ? { error: { desc: 'caps rejected' } } : { return: {} },
            ) + '\n',
          );
        } else if (msg.execute === 'query-status') {
          socket.write(
            JSON.stringify({ return: { status: 'running', running: true } }) + '\n',
          );
        } else if (msg.execute === 'hang') {
          /* intentionally no reply */
        } else {
          socket.write(JSON.stringify({ return: {} }) + '\n');
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(sockPath, () =>
      resolve({
        path: sockPath,
        connection: () => connection,
        close: () =>
          new Promise((r) => {
            connection?.destroy();
            server.close(() => r());
          }),
      }),
    );
  });
}

describe('QmpClient', () => {
  const servers: FakeQmp[] = [];

  afterEach(async () => {
    for (const s of servers) await s.close();
    servers.length = 0;
  });

  async function fake(name: string, opts?: { failCapabilities?: boolean }) {
    const f = await startFakeQmp(name, opts);
    servers.push(f);
    return f;
  }

  it('completes the capabilities handshake on connect', async () => {
    const f = await fake('handshake');
    const client = new QmpClient();
    await expect(client.connect(f.path)).resolves.toBeUndefined();
    client.close();
  });

  it('rejects connect when capabilities negotiation fails', async () => {
    const f = await fake('capfail', { failCapabilities: true });
    const client = new QmpClient();
    await expect(client.connect(f.path)).rejects.toThrow(/caps rejected/);
    client.close();
  });

  it('returns command results', async () => {
    const f = await fake('cmd');
    const client = new QmpClient();
    await client.connect(f.path);
    await expect(client.execute('query-status')).resolves.toMatchObject({
      status: 'running',
    });
    client.close();
  });

  it('emits async events by name', async () => {
    const f = await fake('event');
    const client = new QmpClient();
    await client.connect(f.path);

    const shutdown = new Promise((resolve) => client.once('SHUTDOWN', resolve));
    f.connection()!.write(
      JSON.stringify({ event: 'SHUTDOWN', data: { guest: true } }) + '\n',
    );
    await expect(shutdown).resolves.toMatchObject({ event: 'SHUTDOWN' });
    client.close();
  });

  it('rejects in-flight commands when the connection closes', async () => {
    const f = await fake('close');
    const client = new QmpClient();
    await client.connect(f.path);

    const pending = client.execute('hang'); // server never replies
    client.close();
    await expect(pending).rejects.toThrow(/closed/);
  });
});
