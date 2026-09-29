import { EventEmitter } from 'events';

const CTRL_C = 0x03;

/**
 * Owns the terminal's stdin for the node's lifetime and hands single key
 * presses to whoever listens, so nothing else in the node has to touch stdin
 * (the spinners pass `discardStdin: false` for that reason).
 *
 * Stdin is held in raw mode so keys arrive one at a time and are not echoed.
 * Raw mode disables the terminal's own Ctrl+C, so it is turned back into
 * SIGINT here. Without a TTY there is no operator at a keyboard, and nothing
 * is set up.
 */
export class OperatorInput extends EventEmitter {
  private listening = false;

  constructor(private readonly stdin: NodeJS.ReadStream = process.stdin) {
    super();
  }

  start(): void {
    if (this.listening || !this.stdin.isTTY) return;
    this.listening = true;

    this.stdin.setRawMode(true);
    this.stdin.on('data', this.onData);
    this.stdin.resume();
  }

  /** Hands the terminal back in its normal mode. */
  stop(): void {
    if (!this.listening) return;
    this.listening = false;

    this.stdin.off('data', this.onData);
    this.stdin.pause();
    this.stdin.setRawMode(false);
  }

  private onData = (chunk: Buffer): void => {
    if (chunk[0] === CTRL_C) {
      process.emit('SIGINT');
      return;
    }

    this.emit('key', chunk.toString());
  };
}
