import fs from 'fs/promises';

/** Bytes of a process log kept for a boot failure's message. */
const LOG_TAIL_BYTES = 8192;

/** QEMU exited before the boot finished connecting to it. */
export class QemuExitedError extends Error {
  constructor(exitCode: number | null, signal: string | null, readonly outputTail: string) {
    super(describeQemuExit(exitCode, signal, outputTail));
  }
}

/** The vsock bridge died before the boot completed (a bind failure). */
export class BridgeExitedError extends Error {
  constructor(readonly outputTail: string) {
    super('vsock host bridge exited during boot' + (outputTail ? `: ${outputTail.trim()}` : ''));
  }
}

/** The last {@link LOG_TAIL_BYTES} of a log file, or '' when unreadable. */
export async function readLogTail(file: string): Promise<string> {
  try {
    return (await fs.readFile(file, 'utf8')).slice(-LOG_TAIL_BYTES);
  } catch {
    return '';
  }
}

/**
 * Did a boot fail because our vsock CID (QEMU) or host vsock port (socat) is
 * already taken on the host? The kernel is the final arbiter of both, so this
 * is retriable with a fresh CID even when the lock registry believed it free
 * (an unregistered vsock user, or a lost reclaim race).
 */
export function isVsockCollision(error: unknown): boolean {
  if (error instanceof QemuExitedError) {
    return /unable to set guest cid/i.test(error.outputTail);
  }
  if (error instanceof BridgeExitedError) {
    return /address already in use/i.test(error.outputTail);
  }
  return false;
}

/**
 * Did QEMU fail to bind a forwarded host port? A port is allocated free and
 * released before QEMU binds it, so another process can take it in between:
 * retriable with a fresh port.
 */
export function isHostPortCollision(error: unknown): boolean {
  return (
    error instanceof QemuExitedError &&
    /could not set up host forwarding rule/i.test(error.outputTail)
  );
}

/**
 * Did QEMU fail to bind the passed-through GPU to its iommufd because the
 * device is still open? VFIO's cdev path refuses a second open. Waiting for
 * the previous QEMU to be reaped (QEMU_REAP_TIMEOUT_MS) should make this
 * unreachable; if it still happens, the refused bind has already stranded the
 * holder's VM, so it is logged loudly and the boot retried.
 */
export function isGpuStillHeld(error: unknown): boolean {
  return (
    error instanceof QemuExitedError &&
    /vfio .*error bind device fd=\d+ to iommufd=\d+: Invalid argument/i.test(error.outputTail)
  );
}

function describeQemuExit(
  exitCode: number | null,
  signal: string | null,
  outputTail: string,
): string {
  const how = signal ? `signal ${signal}` : `code ${exitCode}`;
  const output = outputTail.trim();
  const detail = output ? `\n${output}` : ' No QEMU output was captured.';
  return `QEMU exited during boot (${how}).${detail}`;
}
