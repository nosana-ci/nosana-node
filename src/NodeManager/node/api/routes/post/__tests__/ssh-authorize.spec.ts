import { Keypair } from '@solana/web3.js';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';

import { getSshUserForJob } from '../../../../../provider/sshGateway.js';
import {
  buildSshAuthorizationMessage,
  SSH_AUTHORIZATION_MAX_TTL_MS,
  validateSshAuthorizationRequest,
} from '../ssh-authorize.js';

describe('ssh authorization grants', () => {
  const jobId = 'job-123';
  const nodeId = 'node-abc';
  const network = 'devnet';
  const now = new Date('2026-06-03T22:55:00Z');
  const expiresAt = new Date(now.getTime() + 60_000).toISOString();
  const sshPublicKey =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';

  it('verifies a wallet-signed ephemeral SSH authorization', () => {
    const signer = Keypair.generate();
    const message = buildSshAuthorizationMessage({
      job: jobId,
      node: nodeId,
      sshUser: getSshUserForJob(jobId),
      sshPublicKey,
      expiresAt,
      network,
    });

    const result = validateSshAuthorizationRequest({
      body: {
        message,
        signature: signMessage(message, signer),
      },
      expectedJobId: jobId,
      expectedNodeId: nodeId,
      expectedSigner: signer.publicKey.toString(),
      now,
      network,
    });

    expect(result).toStrictEqual({
      sshPublicKey,
      expiresAt: new Date(expiresAt),
    });
  });

  it('rejects signatures for tampered messages', () => {
    const signer = Keypair.generate();
    const message = buildSshAuthorizationMessage({
      job: jobId,
      node: nodeId,
      sshUser: getSshUserForJob(jobId),
      sshPublicKey,
      expiresAt,
      network,
    });

    expect(() =>
      validateSshAuthorizationRequest({
        body: {
          message: message.replace(jobId, 'other-job'),
          signature: signMessage(message, signer),
        },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.publicKey.toString(),
        now,
        network,
      }),
    ).toThrow('SSH authorization job mismatch');
  });

  it('rejects expired authorizations', () => {
    const signer = Keypair.generate();
    const message = buildSshAuthorizationMessage({
      job: jobId,
      node: nodeId,
      sshUser: getSshUserForJob(jobId),
      sshPublicKey,
      expiresAt: new Date(now.getTime() - 1_000).toISOString(),
      network,
    });

    expect(() =>
      validateSshAuthorizationRequest({
        body: {
          message,
          signature: signMessage(message, signer),
        },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.publicKey.toString(),
        now,
        network,
      }),
    ).toThrow('SSH authorization has expired');
  });

  it('rejects authorizations beyond the max ttl', () => {
    const signer = Keypair.generate();
    const message = buildSshAuthorizationMessage({
      job: jobId,
      node: nodeId,
      sshUser: getSshUserForJob(jobId),
      sshPublicKey,
      expiresAt: new Date(
        now.getTime() + SSH_AUTHORIZATION_MAX_TTL_MS + 1,
      ).toISOString(),
      network,
    });

    expect(() =>
      validateSshAuthorizationRequest({
        body: {
          message,
          signature: signMessage(message, signer),
        },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.publicKey.toString(),
        now,
        network,
      }),
    ).toThrow('SSH authorization expiry is too far in the future');
  });
});

function signMessage(message: string, signer: Keypair): string {
  return Buffer.from(
    nacl.sign.detached(Buffer.from(message, 'utf8'), signer.secretKey),
  ).toString('base64');
}
