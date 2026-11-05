import { createWriteStream, type WriteStream } from 'fs';
import type { Readable } from 'stream';

/**
 * Streams a VM's serial console to a log file in its work dir (`console.log`).
 * Appends, so a node that attaches to a running VM again carries the same file
 * on. Output the guest writes while nobody is connected is dropped by QEMU.
 */
export class VmStateManager {
  private file?: WriteStream;

  constructor(private readonly serial: Readable, private readonly logPath: string) {}

  /** Start streaming the console to the log file. */
  start(): void {
    this.file = createWriteStream(this.logPath, { flags: 'a' });
    this.file.on('error', () => {
      // a log that cannot be written must not take the VM down with it
    });
    this.serial.on('error', () => {
      // the console connection dies with the VM; nothing to report
    });
    this.serial.pipe(this.file);
  }

  /** Stop streaming: close the console connection and the file. */
  stop(): void {
    if (this.file) this.serial.unpipe(this.file);
    this.serial.destroy();
    this.file?.end();
  }
}
