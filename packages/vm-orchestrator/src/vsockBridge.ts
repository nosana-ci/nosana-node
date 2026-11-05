import type { ChildProcess } from 'child_process';

import { SOCAT_BINARY } from './hostTools.js';
import { spawnDetached, type SpawnLike } from './processes.js';

/**
 * The host vsock port a VM's guest bridges its `host.sock` to is this plus the
 * VM's guest CID, so co-tenant VMs (distinct CIDs) never share a listener.
 */
export const HOST_VSOCK_PORT_BASE = 9500;

/** The host vsock port the guest with this CID connects out to. */
export function hostVsockPort(cid: number): number {
  return HOST_VSOCK_PORT_BASE + cid;
}

/**
 * What the bridge for `hostPort` has in its command line, so a live bridge is
 * told from a recycled pid.
 */
export function bridgeCommandMarker(hostPort: number): string {
  return `VSOCK-LISTEN:${hostPort},`;
}

/**
 * Spawn the host `socat` the guest's `host.sock` connections arrive through,
 * detached, its output to `bridgeLog`. socat binds its VSOCK listener at once;
 * the UNIX-CONNECT happens per connection, so this never blocks a boot.
 */
export function spawnBridge(
  spawn: SpawnLike,
  bridgeLog: string,
  hostPort: number,
  hostSocket: string,
): ChildProcess {
  const args = [`VSOCK-LISTEN:${hostPort},reuseaddr,fork`, `UNIX-CONNECT:${hostSocket}`];
  return spawnDetached(spawn, SOCAT_BINARY, args, bridgeLog);
}
