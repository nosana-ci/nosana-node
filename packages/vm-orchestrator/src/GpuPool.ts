/**
 * How long to wait for a SIGKILLed QEMU to be reaped before freeing its GPU.
 *
 * A dying QEMU keeps its VFIO device file open for seconds after the signal
 * (about 7s observed) while the kernel tears the guest down. Booting another VM
 * on that GPU inside the window hits a kernel bug (6.17 VFIO cdev bind): the
 * refused bind overwrites the holder's KVM pointer, so the holder's VM
 * reference is never dropped and the VM leaks until reboot. Only a reaped QEMU
 * is guaranteed to have closed the device.
 */
export const QEMU_REAP_TIMEOUT_MS = 120_000;

/**
 * The VFIO GPUs this process's VMs hold, so a boot never passes through a GPU a previous VM
 * has yet to let go of.
 */
export class GpuPool {
  private readonly inUse = new Set<string>();

  /**
   * Reserve GPUs for the next VM. Throws while a previous VM, booted or attached, still holds
   * any of them: its QEMU has not been reaped yet (see {@link QEMU_REAP_TIMEOUT_MS}).
   */
  reserve(gpus: string[]): void {
    const held = gpus.filter((gpu) => this.inUse.has(gpu));
    if (held.length > 0) {
      throw new Error(`GPU ${held.join(',')} is still held by a previous VM`);
    }
    this.hold(gpus);
  }

  /** Mark GPUs held, as by a VM this process attached to. */
  hold(gpus: string[]): void {
    for (const gpu of gpus) this.inUse.add(gpu);
  }

  /** Free GPUs once the VM that held them has gone. */
  release(gpus: string[]): void {
    for (const gpu of gpus) this.inUse.delete(gpu);
  }
}
