import { EventEmitter } from 'events';
import { Duplex } from 'stream';
import WebSocket from 'ws';
import nacl from 'tweetnacl';
import { getAddressDecoder } from '@solana/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createJobRuntimeWsConnectionHandler } from '../../wsHandler.js';
import type { JobRuntimeDeps } from '../../types.js';
import {
  TERMINAL_AUTHORIZATION_AUDIENCE,
  TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
} from '../terminalAuthorization.js';

const JOB = 'job-123';
const NODE = 'node-abc';

describe('WS /terminal', () => {
  const owner = nacl.sign.keyPair();
  let ws: any;
  let written: Buffer[];
  let stream: Duplex;
  let terminal: ReturnType<typeof vi.fn>;
  let resize: ReturnType<typeof vi.fn>;

  function grant(node = NODE) {
    const message = [
      TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
      '',
      `job: ${JOB}`,
      `node: ${node}`,
      `expiresAt: ${new Date(Date.now() + 60_000).toISOString()}`,
      'op: web',
      'network: devnet',
      `audience: ${TERMINAL_AUTHORIZATION_AUDIENCE}`,
    ].join('\n');
    const signature = Buffer.from(
      nacl.sign.detached(Buffer.from(message, 'utf8'), owner.secretKey),
    ).toString('base64');
    return { message, signature };
  }

  function connect(deps: Partial<JobRuntimeDeps>, body: object) {
    createJobRuntimeWsConnectionHandler({
      chainJobs: {
        get: async () => ({
          project: getAddressDecoder().decode(owner.publicKey),
          timeout: 3600,
          node: NODE,
        }),
      },
      ...deps,
    } as JobRuntimeDeps)(ws);
    ws.emit(
      'message',
      Buffer.from(JSON.stringify({ path: '/terminal', body })),
      false,
    );
  }

  const text = (frame: object) => Buffer.from(JSON.stringify(frame));

  beforeEach(() => {
    written = [];
    stream = new Duplex({
      read() {
        // Output is pushed by the tests.
      },
      write(chunk, _encoding, callback) {
        written.push(chunk);
        callback();
      },
    });
    resize = vi.fn().mockResolvedValue(undefined);
    terminal = vi.fn().mockResolvedValue({
      stream,
      resize,
      inspectExitCode: async () => 0,
      close: () => stream.destroy(),
    });
    ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close: vi.fn(),
      send: vi.fn(),
      ping: vi.fn(),
    });
  });

  it('opens the session a signed grant names and bridges it to the socket', async () => {
    connect(
      { terminal, network: 'devnet' },
      { jobAddress: JOB, ...grant(), cols: 120, rows: 40 },
    );
    await vi.waitFor(() => expect(terminal).toHaveBeenCalled());
    expect(terminal).toHaveBeenCalledWith(JOB, {
      op: 'web',
      cols: 120,
      rows: 40,
    });

    stream.push(Buffer.from('$ '));
    await vi.waitFor(() =>
      expect(ws.send).toHaveBeenCalledWith(
        Buffer.from('$ '),
        { binary: true },
        expect.any(Function),
      ),
    );

    // Frames after the handshake belong to the terminal, not the dispatcher.
    ws.emit('message', text({ type: 'stdin', data: 'ls\n' }), false);
    ws.emit('message', text({ type: 'resize', cols: 80, rows: 24 }), false);
    ws.emit('message', Buffer.from('raw'), true);
    expect(Buffer.concat(written).toString()).toBe('ls\nraw');
    expect(resize).toHaveBeenCalledWith({ cols: 80, rows: 24 });
    expect(ws.close).not.toHaveBeenCalled();

    stream.push(null);
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1000));
    expect(ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'exit', code: 0 }),
    );
  });

  it('refuses a grant for another node without opening a session', async () => {
    connect(
      { terminal, network: 'devnet' },
      { jobAddress: JOB, ...grant('someone-else') },
    );
    await vi.waitFor(() =>
      expect(ws.close).toHaveBeenCalledWith(
        4001,
        'Unauthorized Request: Terminal authorization node mismatch',
      ),
    );
    expect(terminal).not.toHaveBeenCalled();
  });

  it('checks the grant against the host node when the host names one', async () => {
    connect(
      { terminal, network: 'devnet', nodeAddress: 'node-host' },
      { jobAddress: JOB, ...grant() },
    );
    await vi.waitFor(() =>
      expect(ws.close).toHaveBeenCalledWith(
        4001,
        'Unauthorized Request: Terminal authorization node mismatch',
      ),
    );
    expect(terminal).not.toHaveBeenCalled();
  });

  it('opens a grant that names the host node', async () => {
    connect(
      { terminal, network: 'devnet', nodeAddress: 'node-host' },
      { jobAddress: JOB, ...grant('node-host') },
    );
    await vi.waitFor(() => expect(terminal).toHaveBeenCalled());
  });

  it('refuses when the host serves no terminal', async () => {
    connect({ network: 'devnet' }, { jobAddress: JOB, ...grant() });
    await vi.waitFor(() =>
      expect(ws.close).toHaveBeenCalledWith(1011, 'terminal unavailable'),
    );
  });
});
