import { PublicKey } from '@solana/web3.js';
import { Response } from 'express';
import nacl from 'tweetnacl';

import { configs } from '../../../../configs/configs.js';
import {
  getSshUserForJob,
  isSshPublicKey,
} from '../../../../provider/sshGateway.js';
import { NodeAPIRequest } from '../../types/index.js';

export const SSH_AUTHORIZATION_MESSAGE_HEADER = 'Nosana SSH Authorization v1';
export const SSH_AUTHORIZATION_MAX_TTL_MS = 5 * 60 * 1000;

export type SshAuthorizationRequestBody = {
  message?: string;
  signature?: string | number[];
};

export type ParsedSshAuthorizationMessage = {
  job: string;
  node: string;
  sshUser: string;
  sshPublicKey: string;
  expiresAt: string;
  network?: string;
  audience?: string;
};

export async function postSshAuthorizeRoute(
  req: NodeAPIRequest<{ jobId: string }, SshAuthorizationRequestBody>,
  res: Response,
) {
  try {
    const jobId = req.params.jobId;
    const flow = req.repository?.getFlow(jobId);
    if (!flow) {
      res.status(404).json({ error: `Could not find active job ${jobId}` });
      return;
    }

    const authorization = validateSshAuthorizationRequest({
      body: req.body,
      expectedJobId: jobId,
      expectedNodeId: req.address!.toString(),
      expectedSigner: flow.project,
      now: new Date(),
      network: configs().network,
    });

    await req.provider?.authorizeEphemeralSshKeyForJob(
      jobId,
      authorization.sshPublicKey,
      authorization.expiresAt,
    );

    res.status(201).json({
      authorized: true,
      job: jobId,
      sshUser: getSshUserForJob(jobId),
      expiresAt: authorization.expiresAt.toISOString(),
    });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : 'Invalid SSH authorization',
    });
  }
}

export function buildSshAuthorizationMessage({
  job,
  node,
  sshUser,
  sshPublicKey,
  expiresAt,
  network,
  audience = 'nosana-ssh-gateway',
}: ParsedSshAuthorizationMessage): string {
  return [
    SSH_AUTHORIZATION_MESSAGE_HEADER,
    '',
    `job: ${job}`,
    `node: ${node}`,
    `sshUser: ${sshUser}`,
    `sshPublicKey: ${sshPublicKey}`,
    `expiresAt: ${expiresAt}`,
    `network: ${network ?? configs().network}`,
    `audience: ${audience}`,
  ].join('\n');
}

export function validateSshAuthorizationRequest({
  body,
  expectedJobId,
  expectedNodeId,
  expectedSigner,
  now,
  network,
}: {
  body: SshAuthorizationRequestBody;
  expectedJobId: string;
  expectedNodeId: string;
  expectedSigner: string;
  now: Date;
  network: string;
}): { sshPublicKey: string; expiresAt: Date } {
  if (!body?.message || !body.signature) {
    throw new Error('Expected message and signature');
  }

  const parsed = parseSshAuthorizationMessage(body.message);
  const expectedUser = getSshUserForJob(expectedJobId);

  if (parsed.job !== expectedJobId) {
    throw new Error('SSH authorization job mismatch');
  }
  if (parsed.node !== expectedNodeId) {
    throw new Error('SSH authorization node mismatch');
  }
  if (parsed.sshUser !== expectedUser) {
    throw new Error('SSH authorization user mismatch');
  }
  if (parsed.network && parsed.network !== network) {
    throw new Error('SSH authorization network mismatch');
  }
  if (parsed.audience && parsed.audience !== 'nosana-ssh-gateway') {
    throw new Error('SSH authorization audience mismatch');
  }
  if (!isSshPublicKey(parsed.sshPublicKey)) {
    throw new Error('Invalid SSH public key');
  }

  const expiresAt = new Date(parsed.expiresAt);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new Error('Invalid SSH authorization expiry');
  }
  if (expiresAt.getTime() <= now.getTime()) {
    throw new Error('SSH authorization has expired');
  }
  if (expiresAt.getTime() > now.getTime() + SSH_AUTHORIZATION_MAX_TTL_MS) {
    throw new Error('SSH authorization expiry is too far in the future');
  }

  const signature = decodeSignature(body.signature);
  const signer = new PublicKey(expectedSigner);
  const verified = nacl.sign.detached.verify(
    Buffer.from(body.message, 'utf8'),
    signature,
    signer.toBytes(),
  );

  if (!verified) {
    throw new Error('Invalid SSH authorization signature');
  }

  return {
    sshPublicKey: parsed.sshPublicKey,
    expiresAt,
  };
}

export function parseSshAuthorizationMessage(
  message: string,
): ParsedSshAuthorizationMessage {
  const lines = message.split(/\r?\n/);
  if (lines[0] !== SSH_AUTHORIZATION_MESSAGE_HEADER) {
    throw new Error('Invalid SSH authorization message header');
  }

  const fields: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const separator = line.indexOf(':');
    if (separator === -1) {
      throw new Error('Invalid SSH authorization message field');
    }

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || !value || fields[key]) {
      throw new Error('Invalid SSH authorization message field');
    }
    fields[key] = value;
  }

  for (const required of [
    'job',
    'node',
    'sshUser',
    'sshPublicKey',
    'expiresAt',
  ]) {
    if (!fields[required]) {
      throw new Error(`Missing SSH authorization field: ${required}`);
    }
  }

  return fields as ParsedSshAuthorizationMessage;
}

function decodeSignature(signature: string | number[]): Uint8Array {
  if (Array.isArray(signature)) {
    if (
      signature.length !== 64 ||
      !signature.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
    ) {
      throw new Error('Invalid SSH authorization signature');
    }
    return Uint8Array.from(signature);
  }

  const decoded = Buffer.from(signature, 'base64');
  if (decoded.length !== 64 || decoded.toString('base64') !== signature) {
    throw new Error('Invalid SSH authorization signature');
  }

  return decoded;
}
