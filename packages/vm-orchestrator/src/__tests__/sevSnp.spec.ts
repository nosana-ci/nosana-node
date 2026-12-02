import { describe, expect, it, vi } from 'vitest';

import { hostHasSevSnp, SEV_SNP_PARAMETER } from '../sevSnp.js';

describe('hostHasSevSnp', () => {
  it('reads kvm_amd’s sev_snp parameter, Y on a host running SEV-SNP', () => {
    const readText = vi.fn(() => 'Y\n');
    expect(hostHasSevSnp(readText)).toBe(true);
    expect(readText).toHaveBeenCalledWith(SEV_SNP_PARAMETER);
  });

  it('answers false when SEV-SNP is off', () => {
    expect(hostHasSevSnp(() => 'N\n')).toBe(false);
  });

  it('answers false on a host without kvm_amd (Intel, the module not loaded)', () => {
    const readText = () => {
      throw new Error(`ENOENT: no such file or directory, open '${SEV_SNP_PARAMETER}'`);
    };
    expect(hostHasSevSnp(readText)).toBe(false);
  });
});
