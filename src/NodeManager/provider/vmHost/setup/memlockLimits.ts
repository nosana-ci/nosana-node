/** Where pam_limits reads per-user limits at login. */
export const MEMLOCK_LIMITS_FILE = '/etc/security/limits.d/99-nosana-vm.conf';

/** The pam_limits lines that let the user lock any amount of memory, as VFIO pins a VM's RAM. */
export function unlimitedMemlockLimits(user: string): string {
  return (
    "# Written by nosana-node vm-setup: VFIO pins a VM's RAM.\n" +
    `${user} soft memlock unlimited\n` +
    `${user} hard memlock unlimited\n`
  );
}

/** The prlimit arguments that let a running process lock any amount of memory. */
export function unlimitedMemlockPrlimitArgs(pid: number): string[] {
  return ['--pid', String(pid), '--memlock=unlimited:unlimited'];
}
