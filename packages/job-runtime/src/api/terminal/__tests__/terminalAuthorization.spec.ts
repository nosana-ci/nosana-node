import { getAddressDecoder } from '@solana/kit';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';

import {
  TERMINAL_AUTHORIZATION_AUDIENCE,
  TERMINAL_AUTHORIZATION_MAX_TTL_MS,
  TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
  validateTerminalAuthorizationRequest,
} from '../terminalAuthorization.js';

/** Builds the message a wallet signs; mirrors parseTerminalAuthorizationMessage. */
function buildTerminalAuthorizationMessage({
  job,
  node,
  expiresAt,
  op,
  network,
  audience = TERMINAL_AUTHORIZATION_AUDIENCE,
}: {
  job: string;
  node: string;
  expiresAt: string;
  op?: string;
  network: string;
  audience?: string;
}): string {
  const lines = [
    TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
    '',
    `job: ${job}`,
    `node: ${node}`,
    `expiresAt: ${expiresAt}`,
  ];
  if (op) lines.push(`op: ${op}`);
  lines.push(`network: ${network}`, `audience: ${audience}`);
  return lines.join('\n');
}

/** A wallet's keys: its secret key, and its address. */
type Signer = { secretKey: Uint8Array; address: string };

function generateSigner(): Signer {
  const keys = nacl.sign.keyPair();
  return {
    secretKey: keys.secretKey,
    address: getAddressDecoder().decode(keys.publicKey),
  };
}

describe('terminal authorization grants', () => {
  const jobId = 'job-123';
  const nodeId = 'node-abc';
  const network = 'devnet';
  const now = new Date('2026-06-03T22:55:00Z');
  const expiresAt = new Date(now.getTime() + 60_000).toISOString();

  const signMessage = (message: string, signer: Signer): string =>
    Buffer.from(
      nacl.sign.detached(Buffer.from(message, 'utf8'), signer.secretKey),
    ).toString('base64');

  it('verifies a wallet-signed terminal authorization', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt,
      network,
    });

    const result = validateTerminalAuthorizationRequest({
      body: { message, signature: signMessage(message, signer) },
      expectedJobId: jobId,
      expectedNodeId: nodeId,
      expectedSigner: signer.address,
      now,
      network,
    });

    expect(result).toStrictEqual({
      expiresAt: new Date(expiresAt),
      op: undefined,
    });
  });

  it('preserves a signed operation selector', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt,
      op: 'my-op',
      network,
    });

    const result = validateTerminalAuthorizationRequest({
      body: { message, signature: signMessage(message, signer) },
      expectedJobId: jobId,
      expectedNodeId: nodeId,
      expectedSigner: signer.address,
      now,
      network,
    });

    expect(result.op).toBe('my-op');
  });

  it('rejects signatures for tampered messages', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt,
      network,
    });

    expect(() =>
      validateTerminalAuthorizationRequest({
        body: {
          message: message.replace(jobId, 'other-job'),
          signature: signMessage(message, signer),
        },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.address,
        now,
        network,
      }),
    ).toThrow('Terminal authorization job mismatch');
  });

  it('rejects a node mismatch', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: 'someone-else',
      expiresAt,
      network,
    });

    expect(() =>
      validateTerminalAuthorizationRequest({
        body: { message, signature: signMessage(message, signer) },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.address,
        now,
        network,
      }),
    ).toThrow('Terminal authorization node mismatch');
  });

  it('rejects expired authorizations', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt: new Date(now.getTime() - 1_000).toISOString(),
      network,
    });

    expect(() =>
      validateTerminalAuthorizationRequest({
        body: { message, signature: signMessage(message, signer) },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.address,
        now,
        network,
      }),
    ).toThrow('Terminal authorization has expired');
  });

  it('rejects authorizations beyond the max ttl', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt: new Date(
        now.getTime() + TERMINAL_AUTHORIZATION_MAX_TTL_MS + 60_000,
      ).toISOString(),
      network,
    });

    expect(() =>
      validateTerminalAuthorizationRequest({
        body: { message, signature: signMessage(message, signer) },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.address,
        now,
        network,
      }),
    ).toThrow('Terminal authorization expiry is too far in the future');
  });

  it('rejects a network mismatch', () => {
    const signer = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt,
      network: 'mainnet',
    });

    expect(() =>
      validateTerminalAuthorizationRequest({
        body: { message, signature: signMessage(message, signer) },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.address,
        now,
        network,
      }),
    ).toThrow('Terminal authorization network mismatch');
  });

  it('rejects a wrong signer', () => {
    const signer = generateSigner();
    const otherSigner = generateSigner();
    const message = buildTerminalAuthorizationMessage({
      job: jobId,
      node: nodeId,
      expiresAt,
      network,
    });

    expect(() =>
      validateTerminalAuthorizationRequest({
        body: { message, signature: signMessage(message, otherSigner) },
        expectedJobId: jobId,
        expectedNodeId: nodeId,
        expectedSigner: signer.address,
        now,
        network,
      }),
    ).toThrow('Invalid terminal authorization signature');
  });
});
