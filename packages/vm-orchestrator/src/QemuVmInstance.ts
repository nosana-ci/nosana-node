import type { ChildProcess } from 'child_process';

import { QEMU_REAP_TIMEOUT_MS } from './GpuPool.js';
import type { VmInstance, VmRecord } from './Hypervisor.js';
import { childExit, killProcess, killProcessGroup, type KillLike } from './processes.js';
import type { QmpClient } from './QmpClient.js';
import { sleep, waitAtMost } from './util.js';
import type { VmStateManager } from './VmStateManager.js';
import { removeWorkDir } from './workDirs.js';

/** How often the pid of a QEMU this process did not spawn is checked for its exit. */
const EXIT_POLL_MS = 250;

/** A VM as an instance drives it. */
export interface QemuVm {
  record: VmRecord;
  /** The QMP control connection. */
  qmp: QmpClient;
  /** The serial console, streaming to the work dir's log. */
  consoleLog: VmStateManager;
  /** QEMU's ChildProcess when this process spawned it; absent after attach. */
  qemu?: ChildProcess;
}

/** How an instance acts on the host; the hypervisor provides it. */
export interface QemuVmInstanceSystem {
  /** Is a pid alive? */
  isPidAlive: (pid: number) => boolean;
  /** Signal a process (a negative pid: its process group). */
  killPid: KillLike;
  /** Free the VM's GPUs and CID; called once QEMU is reaped. */
  release: () => Promise<void>;
}

/** A VM booted or attached by {@link QemuHypervisor}. */
export class QemuVmInstance implements VmInstance {
  readonly record: VmRecord;
  private exit?: Promise<number | null>;

  constructor(private readonly vm: QemuVm, private readonly system: QemuVmInstanceSystem) {
    this.record = vm.record;
  }

  waitForExit(): Promise<number | null> {
    this.exit ??= this.vm.qemu ? childExit(this.vm.qemu) : this.pollExit();
    return this.exit;
  }

  async shutdown(): Promise<void> {
    try {
      await this.vm.qmp.execute('system_powerdown');
    } catch {
      // best-effort; destroy() force-kills if this doesn't take
    }
  }

  async destroy(): Promise<void> {
    const { qmp, consoleLog, record } = this.vm;
    qmp.close();
    consoleLog.stop();
    killProcessGroup(this.system.killPid, record.bridgePid);
    killProcess(this.system.killPid, record.qemuPid);
    // The GPU and CID are freed only once QEMU has been reaped, not merely
    // signalled (see QEMU_REAP_TIMEOUT_MS). If QEMU outlives the wait, they
    // stay reserved until it does exit.
    await waitAtMost(
      this.waitForExit().then(() => this.system.release()),
      QEMU_REAP_TIMEOUT_MS,
    );
    await removeWorkDir(record.workdir).catch(() => undefined);
  }

  /** A QEMU this process did not spawn: poll its pid until it is gone. */
  private async pollExit(): Promise<null> {
    while (this.system.isPidAlive(this.record.qemuPid)) await sleep(EXIT_POLL_MS);
    return null;
  }
}
