import type { CloudInitOptions } from './buildCloudInit.js';
import type { VmSpec } from './VmSpec.js';

/**
 * A running VM as the node records it, so a later node process can find it
 * again ({@link Hypervisor.attach}). Plain data: QEMU and the bridge run
 * detached from the process that booted them.
 */
export interface VmRecord {
  /** The VM's work dir (overlay, sockets, logs). */
  workdir: string;
  /** The VM's QEMU. */
  qemuPid: number;
  /** The host `socat` bridging the guest's vsock connections to {@link hostSocket}. */
  bridgePid: number;
  /** The VM's vsock guest CID; the host vsock port it connects out to is `HOST_VSOCK_PORT_BASE + cid`. */
  cid: number;
  /** The host port forwarded to the job runtime's API in the guest (8080). */
  apiHostPort: number;
  /** The node-served unix socket the bridge connects to (the job dir's `host.sock`). */
  hostSocket: string;
  /** Host PCI addresses of the GPUs passed through (VFIO). */
  gpus: string[];
}

/** What a VM is booted with besides its {@link VmSpec}. */
export interface BootOptions {
  /** Resolved local path of the base image. */
  imagePath: string;
  /** The node-served unix socket the guest's `host.sock` is bridged to. */
  hostSocket: string;
  /** What cloud-init writes into the guest; the host vsock port is filled in at boot. */
  cloudInit: Omit<CloudInitOptions, 'hostVsockPort'>;
  /** Optional progress logger, called at each boot step. */
  log?: (message: string) => void;
}

/** A VM this process booted or attached to. */
export interface VmInstance {
  /** What to store to {@link Hypervisor.attach} again; updated when attach re-spawns the bridge. */
  readonly record: VmRecord;
  /** Resolves when QEMU has exited: its exit code when this process spawned it, else null. */
  waitForExit(): Promise<number | null>;
  /** Graceful guest power-down (ACPI). */
  shutdown(): Promise<void>;
  /** Kill QEMU and the bridge, wait for QEMU to be reaped, free its GPUs and CID, remove the work dir. */
  destroy(): Promise<void>;
}

/** Boots VMs and finds them again after a node restart. */
export interface Hypervisor {
  /** Boot a VM from a base image. */
  boot(spec: VmSpec, opts: BootOptions): Promise<VmInstance>;
  /** Take over a VM a previous node process booted; {@link VmNotRunningError} when it is gone. */
  attach(record: VmRecord): Promise<VmInstance>;
  /** Is the record's QEMU still running (its pid, naming the record's work dir)? */
  isRunning(record: VmRecord): Promise<boolean>;
  /** Remove the VM work dirs no record in `keep` names and no process uses. */
  sweepWorkDirs(keep: string[]): Promise<void>;
  /**
   * Free what a VM whose QEMU is no longer running left behind: its bridge,
   * its CID lock, its GPUs and its work dir. Refuses a VM that runs.
   */
  release(record: VmRecord): Promise<void>;
}

/** {@link Hypervisor.attach} found no QEMU of this record running. */
export class VmNotRunningError extends Error {
  constructor(readonly record: VmRecord) {
    super(`VM ${record.workdir} is not running (QEMU pid ${record.qemuPid})`);
  }
}
