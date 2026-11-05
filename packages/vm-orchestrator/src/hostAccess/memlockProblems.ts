import type { VmHostAccess } from './VmHostAccess.js';

const BYTES_PER_MIB = 1024 * 1024;

/**
 * Whether the user may lock the guest's RAM, which GPU passthrough pins. Root may lock any
 * amount; so may a user whose limit is unknown, which QEMU then reports itself.
 */
export function memlockProblems(memoryMiB: number, host: VmHostAccess): string[] {
  if (host.isRoot) return [];
  const limit = host.memlockLimitBytes();
  if (limit === undefined || limit >= memoryMiB * BYTES_PER_MIB) return [];
  const limitMiB = Math.floor(limit / BYTES_PER_MIB);
  return [
    `the locked-memory limit (${limitMiB} MiB) is below the VM's ${memoryMiB} MiB, which ` +
      'GPU passthrough pins: raise memlock for this user (/etc/security/limits.d, or ' +
      'LimitMEMLOCK=infinity in its systemd unit)',
  ];
}
