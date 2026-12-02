import { readFileSync } from 'fs';

/** The kvm_amd parameter that reads `Y` while the host kernel runs SEV-SNP. */
export const SEV_SNP_PARAMETER = '/sys/module/kvm_amd/parameters/sev_snp';

/** Reads a file's text; throws when it cannot. */
export type ReadText = (file: string) => string;

/**
 * Whether the host kernel runs AMD SEV-SNP, so it can launch confidential VMs: false on any
 * other host (Intel, kvm_amd not loaded, SNP off in the BIOS or the kernel).
 */
export function hostHasSevSnp(readText: ReadText = (file) => readFileSync(file, 'utf8')): boolean {
  try {
    return readText(SEV_SNP_PARAMETER).trim() === 'Y';
  } catch {
    return false;
  }
}
