import { describe, expect, it } from 'vitest';

import { dockerDefaultProfile } from '../dockerDefaultProfile.js';
import { jobSeccompProfile } from '../jobSeccompProfile.js';
import type { SeccompProfile, SeccompRule } from '../types.js';

const profile: SeccompProfile = JSON.parse(jobSeccompProfile());

/** What the profile does with setsockopt(fd, level, optname). */
function setsockopt(level: bigint, optname: bigint): string {
  const args = [3n, level, optname];
  const actions = new Set(
    profile.syscalls
      .filter((rule) => rule.names.includes('setsockopt'))
      .filter((rule) =>
        (rule.args ?? []).every(
          (arg) =>
            (args[arg.index] & BigInt(arg.value)) === BigInt(arg.valueTwo ?? 0),
        ),
      )
      .map((rule) => rule.action),
  );
  expect(actions.size).toBeLessThanOrEqual(1);
  return [...actions][0] ?? profile.defaultAction;
}

describe('jobSeccompProfile', () => {
  it('refuses TCP_ULP on TCP, whatever the upper halves of the registers hold', () => {
    expect(setsockopt(6n, 31n)).toBe('SCMP_ACT_ERRNO');
    expect(setsockopt(6n | (1n << 32n), 31n | (1n << 32n))).not.toBe(
      'SCMP_ACT_ALLOW',
    );
  });

  it('allows every other option', () => {
    for (let level = 0n; level < 300n; level++) {
      for (let optname = 0n; optname < 64n; optname++) {
        if (level === 6n && optname === 31n) continue;
        expect(setsockopt(level, optname)).toBe('SCMP_ACT_ALLOW');
      }
    }
  });

  it("is docker's default profile otherwise, without io_uring", () => {
    const others = (rules: SeccompRule[]) =>
      rules
        .map((rule) => ({
          ...rule,
          names: rule.names.filter(
            (n) => n !== 'setsockopt' && n !== 'socketcall',
          ),
        }))
        .filter((rule) => rule.names.length > 0);
    expect(others(profile.syscalls)).toEqual(
      others(dockerDefaultProfile.syscalls),
    );
    expect(jobSeccompProfile()).not.toContain('io_uring');
  });
});
