import { describe, expect, it } from 'vitest';

import { carrySshKeysToRevision } from '../carrySshKeysToRevision.js';

const key = (suffix: string, comment = suffix) =>
  `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq${suffix} ${comment}`;
const [a, b, c, d] = ['5', '6', '7', '8'].map((suffix) => key(suffix));
const expiresAt = '2026-08-30T13:00:00.000Z';

describe('carrySshKeysToRevision', () => {
  it('removes keys the new definition drops and grants the ones it adds', () => {
    expect(
      carrySshKeysToRevision(
        [{ sshPublicKey: a }, { sshPublicKey: b }],
        [a, b],
        [b, c],
      ),
    ).toEqual([{ sshPublicKey: b }, { sshPublicKey: c }]);
  });

  it('keeps grants made through the SSH routes, with their expiries', () => {
    expect(
      carrySshKeysToRevision(
        [{ sshPublicKey: a }, { sshPublicKey: d, expiresAt }],
        [a],
        [],
      ),
    ).toEqual([{ sshPublicKey: d, expiresAt }]);
  });

  it('keeps a revoked key revoked when both definitions list it', () => {
    expect(
      carrySshKeysToRevision([{ sshPublicKey: b }], [a, b], [a, b]),
    ).toEqual([{ sshPublicKey: b }]);
  });

  it('replaces a grant of a key the new definition adds with a permanent one', () => {
    expect(
      carrySshKeysToRevision([{ sshPublicKey: d, expiresAt }], [], [d]),
    ).toEqual([{ sshPublicKey: d }]);
  });

  it('removes a dropped key whatever comment it was granted with', () => {
    expect(
      carrySshKeysToRevision([{ sshPublicKey: key('5', 'laptop') }], [a], []),
    ).toEqual([]);
  });
});
