import fs from 'fs/promises';
import { StringDecoder } from 'string_decoder';
import { setTimeout as sleep } from 'timers/promises';

/** How much of a followed file is read at a time. */
const READ_CHUNK_BYTES = 64 * 1024;

/** What followFile follows and how. */
export interface FollowFileOptions {
  /** The file followed, from its start. */
  file: string;
  /** Takes the text written since the last read; a UTF-8 character split across reads comes whole. */
  onText: (text: string) => void;
  /** How long to wait before looking again when nothing new was written. */
  pollMs: number;
}

/**
 * Follows a file from its start as it grows, until the function it answers is called. A file
 * not there yet is waited for; one that cannot be read is not followed further.
 */
export function followFile(options: FollowFileOptions): () => void {
  const follower = new FileFollower(options);
  void follower.run();
  return () => follower.stop();
}

/** One file followed: where it was read up to, and whether to go on. */
class FileFollower {
  private isFollowing = true;
  /**
   * Kept open once there: a file's removal (a VM's work dir going) unlinks it, and what was
   * written last is still read from it.
   */
  private handle: fs.FileHandle | undefined;
  private position = 0;
  private readonly decoder = new StringDecoder('utf8');
  private readonly buffer = Buffer.alloc(READ_CHUNK_BYTES);

  constructor(private readonly options: FollowFileOptions) {}

  stop(): void {
    this.isFollowing = false;
  }

  async run(): Promise<void> {
    try {
      while (this.isFollowing) await this.readNext();
    } catch {
      // A file that cannot be read is not followed further.
    } finally {
      await this.handle?.close().catch(() => undefined);
    }
  }

  /** Hands on what was written since the last read, or waits when nothing was. */
  private async readNext(): Promise<void> {
    const { file, onText, pollMs } = this.options;
    this.handle ??= await fs.open(file, 'r').catch(() => undefined);
    const bytesRead = await this.readAtPosition();
    if (bytesRead === 0) {
      await sleep(pollMs);
      return;
    }
    this.position += bytesRead;
    onText(this.decoder.write(this.buffer.subarray(0, bytesRead)));
  }

  private async readAtPosition(): Promise<number> {
    if (!this.handle) return 0;
    const { bytesRead } = await this.handle.read(this.buffer, 0, this.buffer.length, this.position);
    return bytesRead;
  }
}
