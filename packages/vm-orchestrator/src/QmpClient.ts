import net from 'net';

/** A QMP error reply's body. */
export interface QmpError {
  class?: string;
  desc?: string;
}

/** One message from QEMU: a greeting, a command reply, or an async event. */
export interface QmpMessage {
  event?: string;
  data?: unknown;
  return?: unknown;
  error?: QmpError;
  [key: string]: unknown;
}

interface PendingReply {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Minimal QMP (QEMU Machine Protocol) client over a unix socket.
 *
 * QMP is newline-delimited JSON. On connect, QEMU sends a greeting
 * (`{"QMP": …}`); the client must answer with `qmp_capabilities` before issuing
 * commands, which {@link connect} does before resolving. Command replies arrive
 * in order (async events interleave and are ignored), so replies are
 * correlated FIFO. This is the control channel the hypervisor uses to power
 * the guest down.
 */
export class QmpClient {
  private socket?: net.Socket;
  private buffer = '';
  private isGreeted = false;
  private isClosed = false;
  private readonly pending: PendingReply[] = [];
  /** Settles {@link connect} once the capabilities handshake is done. */
  private ready?: PendingReply;

  /** Connect to QEMU's QMP socket and negotiate capabilities. */
  connect(socketPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      this.socket = socket;
      this.ready = { resolve: () => resolve(), reject };

      socket.on('data', (chunk) => this.onData(chunk));
      // After the greeting a socket error surfaces as 'close', which rejects
      // the commands in flight.
      socket.on('error', (error) => {
        if (!this.isGreeted) reject(error);
      });
      socket.on('close', () => this.onClose());
    });
  }

  /** Run a QMP command; resolves with its `return`, rejects with its error. */
  execute(command: string, args?: object): Promise<unknown> {
    const { socket } = this;
    if (!socket || this.isClosed) {
      return Promise.reject(new Error('QMP not connected'));
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      const payload = args ? { execute: command, arguments: args } : { execute: command };
      socket.write(JSON.stringify(payload) + '\n');
    });
  }

  /** Close the connection; commands in flight are rejected. */
  close(): void {
    this.isClosed = true;
    this.socket?.destroy();
    this.socket = undefined;
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const message = parseMessage(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      if (message) this.dispatch(message);
    }
  }

  private dispatch(message: QmpMessage): void {
    if (!this.isGreeted && 'QMP' in message) {
      this.negotiateCapabilities();
      return;
    }
    if (!('return' in message || 'error' in message)) return;
    const reply = this.pending.shift();
    if (!reply) return;
    if (message.error) {
      reply.reject(new Error(message.error.desc ?? 'QMP command failed'));
    } else {
      reply.resolve(message.return);
    }
  }

  /** Answer the greeting: once QEMU accepts `qmp_capabilities`, the client is ready. */
  private negotiateCapabilities(): void {
    this.isGreeted = true;
    this.execute('qmp_capabilities').then(
      (value) => this.ready?.resolve(value),
      (error) => this.ready?.reject(error),
    );
  }

  private onClose(): void {
    this.isClosed = true;
    for (const reply of this.pending.splice(0)) {
      reply.reject(new Error('QMP connection closed'));
    }
  }
}

/** A line of QMP as a message; undefined for a blank, partial or garbage line. */
function parseMessage(line: string): QmpMessage | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}
