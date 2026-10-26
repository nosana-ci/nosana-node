import { randomBytes } from 'crypto';
import { createHash, getExposeIdHash } from '@nosana/kit';

/**
 * The stable id an exposed-port endpoint URL is built from. Shared by the job
 * runtime (endpoint derivation), the node's frp proxy generation and the CLI
 * deployment table, so it lives here rather than in any one of them.
 */
export const generateExposeId = (
  flowId: string,
  op: number | string,
  port: number | string,
  isPrivate?: boolean,
): string => {
  const idLength = 45;

  if (isPrivate) {
    const randomData = randomBytes(45).toString('hex');
    return createHash(randomData, idLength);
  } else {
    return getExposeIdHash(flowId, op, port);
  }
};

/**
 * The flow id a deployment's endpoints are derived from instead of the job's
 * own, so every job of one deployment (per project) lands on the same URL.
 * The runtime, the node's frp proxies and the CLI table must all agree on it.
 */
export const deploymentExposeId = (
  deploymentId: string,
  project: string,
): string => createHash(`${deploymentId}:${project}`, 45);
