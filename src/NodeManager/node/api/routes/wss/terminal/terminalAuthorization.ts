import { PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';

import { configs } from '../../../../../configs/configs.js';

export const TERMINAL_AUTHORIZATION_MESSAGE_HEADER =
  'Nosana Terminal Authorization v1';
export const TERMINAL_AUTHORIZATION_MAX_TTL_MS = 5 * 60 * 1000;
export const TERMINAL_AUTHORIZATION_AUDIENCE = 'nosana-web-terminal';

export type TerminalAuthorizationRequest = {
  message?: string;
  signature?: string | number[];
};

export type ParsedTerminalAuthorizationMessage = {
  job: string;
  node: string;
  expiresAt: string;
  op?: string;
  network?: string;
  audience?: string;
};

export function buildTerminalAuthorizationMessage({
  job,
  node,
  expiresAt,
  op,
  network,
  audience = TERMINAL_AUTHORIZATION_AUDIENCE,
}: ParsedTerminalAuthorizationMessage): string {
  const lines = [
    TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
    '',
    `job: ${job}`,
    `node: ${node}`,
    `expiresAt: ${expiresAt}`,
  ];

  if (op) {
    lines.push(`op: ${op}`);
  }

  lines.push(`network: ${network ?? configs().network}`);
  lines.push(`audience: ${audience}`);

  return lines.join('\n');
}

export function validateTerminalAuthorizationRequest({
  body,
  expectedJobId,
  expectedNodeId,
  expectedSigner,
  now,
  network,
}: {
  body: TerminalAuthorizationRequest;
  expectedJobId: string;
  expectedNodeId: string;
  expectedSigner: string;
  now: Date;
  network: string;
}): { expiresAt: Date; op?: string } {
  if (!body?.message || !body.signature) {
    throw new Error('Expected message and signature');
  }

  const parsed = parseTerminalAuthorizationMessage(body.message);

  if (parsed.job !== expectedJobId) {
    throw new Error('Terminal authorization job mismatch');
  }
  if (parsed.node !== expectedNodeId) {
    throw new Error('Terminal authorization node mismatch');
  }
  if (parsed.network && parsed.network !== network) {
    throw new Error('Terminal authorization network mismatch');
  }
  if (parsed.audience && parsed.audience !== TERMINAL_AUTHORIZATION_AUDIENCE) {
    throw new Error('Terminal authorization audience mismatch');
  }
  if (parsed.op && !isSafeOperationSelector(parsed.op)) {
    throw new Error('Invalid terminal operation selector');
  }

  const expiresAt = new Date(parsed.expiresAt);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new Error('Invalid terminal authorization expiry');
  }
  if (expiresAt.getTime() <= now.getTime()) {
    throw new Error('Terminal authorization has expired');
  }
  if (expiresAt.getTime() > now.getTime() + TERMINAL_AUTHORIZATION_MAX_TTL_MS) {
    throw new Error('Terminal authorization expiry is too far in the future');
  }

  const signature = decodeSignature(body.signature);
  const signer = new PublicKey(expectedSigner);
  const verified = nacl.sign.detached.verify(
    Buffer.from(body.message, 'utf8'),
    signature,
    signer.toBytes(),
  );

  if (!verified) {
    throw new Error('Invalid terminal authorization signature');
  }

  return {
    expiresAt,
    op: parsed.op,
  };
}

export function parseTerminalAuthorizationMessage(
  message: string,
): ParsedTerminalAuthorizationMessage {
  const lines = message.split(/\r?\n/);
  if (lines[0] !== TERMINAL_AUTHORIZATION_MESSAGE_HEADER) {
    throw new Error('Invalid terminal authorization message header');
  }

  const fields: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const separator = line.indexOf(':');
    if (separator === -1) {
      throw new Error('Invalid terminal authorization message field');
    }

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || !value || fields[key]) {
      throw new Error('Invalid terminal authorization message field');
    }
    fields[key] = value;
  }

  for (const required of ['job', 'node', 'expiresAt']) {
    if (!fields[required]) {
      throw new Error(`Missing terminal authorization field: ${required}`);
    }
  }

  return fields as ParsedTerminalAuthorizationMessage;
}

export function isSafeOperationSelector(op: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(op);
}

function decodeSignature(signature: string | number[]): Uint8Array {
  if (Array.isArray(signature)) {
    if (
      signature.length !== 64 ||
      !signature.every(
        (value) => Number.isInteger(value) && value >= 0 && value <= 255,
      )
    ) {
      throw new Error('Invalid terminal authorization signature');
    }
    return Uint8Array.from(signature);
  }

  const decoded = Buffer.from(signature, 'base64');
  if (decoded.length !== 64 || decoded.toString('base64') !== signature) {
    throw new Error('Invalid terminal authorization signature');
  }

  return decoded;
}
