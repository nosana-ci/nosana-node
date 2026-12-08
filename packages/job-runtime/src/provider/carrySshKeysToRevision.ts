import { getSshKeyIdentity } from '@nosana/ssh';

import type { SshKeyGrant } from './sshSidecar.js';

/**
 * The SSH keys a job keeps when a definition update swaps in a new revision:
 * its current keys, changed only where the update changed the definition's
 * keys. A key the new definition drops is removed and one it adds is granted
 * without expiry, replacing any grant of the same key, since the owner's latest
 * word on a key wins. Every other key is left as it is: grants made through the
 * SSH routes, their expiries, and revocations of keys both definitions list.
 */
export function carrySshKeysToRevision(
  current: SshKeyGrant[],
  previousDefinitionKeys: string[],
  nextDefinitionKeys: string[],
): SshKeyGrant[] {
  const previous = new Set(previousDefinitionKeys.map(getSshKeyIdentity));
  const next = new Set(nextDefinitionKeys.map(getSshKeyIdentity));
  const added = nextDefinitionKeys.filter(
    (key) => !previous.has(getSshKeyIdentity(key)),
  );
  const changed = new Set([
    ...[...previous].filter((identity) => !next.has(identity)),
    ...added.map(getSshKeyIdentity),
  ]);

  return [
    ...current.filter(
      (key) => !changed.has(getSshKeyIdentity(key.sshPublicKey)),
    ),
    ...added.map((sshPublicKey) => ({ sshPublicKey })),
  ];
}
