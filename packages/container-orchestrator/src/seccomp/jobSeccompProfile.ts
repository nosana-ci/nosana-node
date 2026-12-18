import { dockerDefaultProfile } from './dockerDefaultProfile.js';
import type { SeccompArg, SeccompRule } from './types.js';

// Jobs may not enable kernel TLS: setsockopt(IPPROTO_TCP, TCP_ULP) reaches CVE-2026-145930
// ("Dirty Wrap"), a container-to-host escape on hosts with the tls module loaded.
const IPPROTO_TCP = 6;
const TCP_ULP = 31;
const LOW_32_BITS = 0xffffffff;

// The kernel reads these arguments as int and ignores the upper half of the register, so
// rules compare the low 32 bits only: a plain comparison lets 0x100000006 pass as level 6.
function lowBitsEqual(index: number, value: number): SeccompArg {
  return {
    index,
    value: LOW_32_BITS,
    valueTwo: value,
    op: 'SCMP_CMP_MASKED_EQ',
  };
}

// One condition per rule; together they match every value below 2^12 (far above any level or
// option in use) except `value`.
function lowBitsAllBut(index: number, value: number): SeccompArg[] {
  return Array.from({ length: 12 }, (_, bit) => {
    const mask = ((LOW_32_BITS >>> bit) << bit) >>> 0;
    return {
      index,
      value: mask,
      valueTwo: ((value ^ (1 << bit)) & mask) >>> 0,
      op: 'SCMP_CMP_MASKED_EQ',
    };
  });
}

const allow = (args: SeccompArg[]): SeccompRule => ({
  names: ['setsockopt'],
  action: 'SCMP_ACT_ALLOW',
  args,
});

// setsockopt loses its blanket allow, as libseccomp ignores conditional rules for a call that
// also has one. socketcall loses it too: on 32-bit x86, libseccomp copies the setsockopt rules
// to socketcall, where argument 1 is a pointer they only allow in the unmappable zero page. So
// 32-bit programs that set socket options through socketcall cannot set any.
const KTLS_RULES: SeccompRule[] = [
  ...lowBitsAllBut(1, IPPROTO_TCP).map((level) => allow([level])),
  ...lowBitsAllBut(2, TCP_ULP).map((optname) =>
    allow([lowBitsEqual(1, IPPROTO_TCP), optname]),
  ),
  {
    names: ['setsockopt'],
    action: 'SCMP_ACT_ERRNO',
    errnoRet: 1, // EPERM
    args: [lowBitsEqual(1, IPPROTO_TCP), lowBitsEqual(2, TCP_ULP)],
  },
];

/** Docker's default seccomp profile without kTLS, as JSON. Podman takes it too. */
export function jobSeccompProfile(): string {
  const syscalls = dockerDefaultProfile.syscalls
    .map((rule) => ({
      ...rule,
      names: rule.names.filter((n) => n !== 'setsockopt' && n !== 'socketcall'),
    }))
    .filter((rule) => rule.names.length > 0);
  return JSON.stringify({
    ...dockerDefaultProfile,
    syscalls: [...syscalls, ...KTLS_RULES],
  });
}
