import { PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';
import {
  isSafeTerminalOperation,
  parseTerminalAuthorizationMessage,
  TERMINAL_AUTHORIZATION_AUDIENCE,
  TERMINAL_AUTHORIZATION_MAX_TTL_MS,
  TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
} from '@nosana/ssh';

// The message contract now lives in @nosana/ssh, shared with the client; re-exported
// here so callers and tests keep importing it from this module.
export {
  TERMINAL_AUTHORIZATION_AUDIENCE,
  TERMINAL_AUTHORIZATION_MAX_TTL_MS,
  TERMINAL_AUTHORIZATION_MESSAGE_HEADER,
};
export type { ParsedTerminalAuthorizationMessage } from '@nosana/ssh';

export type TerminalAuthorizationRequest = {
  message?: string;
  signature?: string | number[];
};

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
  if (parsed.op && !isSafeTerminalOperation(parsed.op)) {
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
