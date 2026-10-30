import { existsSync } from 'fs';

/**
 * Well-known monolithic OVMF firmware locations, in priority order: a GPU VM boots a single
 * `-bios OVMF.fd`, not the split CODE/VARS pflash pair.
 */
const OVMF_CANDIDATES = [
  '/usr/share/ovmf/OVMF.fd',
  '/usr/share/OVMF/OVMF.fd',
  '/usr/share/qemu/OVMF.fd',
  '/usr/share/edk2/ovmf/OVMF.fd',
];

/**
 * The OVMF (UEFI) firmware a GPU VM boots as `-bios`, the first of `candidates` present; or
 * undefined, and VMs keep the default firmware (see buildQemuArgs).
 */
export function discoverUefiBios(candidates: string[] = OVMF_CANDIDATES): string | undefined {
  return candidates.find((firmware) => existsSync(firmware));
}
