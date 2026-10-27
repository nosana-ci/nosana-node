import { EventEmitter } from 'events';
import net from 'net';

export interface QmpMessage {
  event?: string;
  data?: unknown;
  return?: unknown;
  error?: { class?: string; desc?: string };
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
 * in order (events may interleave), so replies are correlated FIFO.
 *
 * Emits the QEMU event name (e.g. `'SHUTDOWN'`) and a generic `'event'` for
 * every async event, plus `'close'` when the socket goes away. This is the
 * control channel the hypervisor uses to power the guest down.
 */
export class QmpClient extends EventEmitter {
  private socket: net.Socket | null = null;
  private buffer = '';
  private greeted = false;
  private closed = false;
  private readonly pending: PendingReply[] = [];

  connect(socketPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      this.socket = socket;

      const onReady = () => resolve();
      const onReadyError = (err: Error) => reject(err);
      this.once('_ready', onReady);
      this.once('_ready:error', onReadyError);

      socket.on('data', (chunk) => this.onData(chunk));
      socket.once('error', (err) => {
        if (!this.greeted) reject(err);
        else this.safeEmitError(err);
      });
      socket.on('close', () => this.onClose());
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');

    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;

      let message: QmpMessage;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // ignore partial/garbage lines
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: QmpMessage): void {
    // Greeting -> negotiate capabilities, then the client is ready.
    if (!this.greeted && 'QMP' in message) {
      this.greeted = true;
      this.execute('qmp_capabilities').then(
        () => this.emit('_ready'),
        (err) => this.emit('_ready:error', err),
      );
      return;
    }

    if (message.event) {
      this.emit('event', message);
      this.emit(message.event, message);
      return;
    }

    if ('return' in message || 'error' in message) {
      const reply = this.pending.shift();
      if (!reply) return;
      if (message.error) {
        reply.reject(new Error(message.error.desc ?? 'QMP command failed'));
      } else {
        reply.resolve(message.return);
      }
    }
  }

  execute(command: string, args?: object): Promise<unknown> {
    if (!this.socket || this.closed) {
      return Promise.reject(new Error('QMP not connected'));
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      const payload = args
        ? { execute: command, arguments: args }
        : { execute: command };
      this.socket!.write(JSON.stringify(payload) + '\n');
    });
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
  }

  private onClose(): void {
    if (this.closed && this.pending.length === 0) {
      this.emit('close');
      return;
    }
    this.closed = true;
    while (this.pending.length) {
      this.pending.shift()!.reject(new Error('QMP connection closed'));
    }
    this.emit('close');
  }

  /** Emit 'error' only when observed, so an unhandled error never crashes. */
  private safeEmitError(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }
}
