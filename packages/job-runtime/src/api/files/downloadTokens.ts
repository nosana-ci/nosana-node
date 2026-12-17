import { randomBytes } from 'crypto';

import type {
  ContainerDownloadToken,
  DownloadDisposition,
} from './types.js';

const DEFAULT_TOKEN_TTL_MS = 60_000;
const DEFAULT_MAX_TOKENS = 256;

export interface DownloadTokenGrant {
  jobId: string;
  op?: string;
  path: string;
  disposition?: DownloadDisposition;
  maxBytes?: number;
}

interface StoredToken extends DownloadTokenGrant {
  expiresAtMs: number;
}

export interface DownloadTokenStore {
  issue(grant: DownloadTokenGrant): ContainerDownloadToken;
  consume(token: string, jobId: string): DownloadTokenGrant | undefined;
}

/**
 * In-memory store for short-lived, single-use browser download tokens.
 * Enables native browser streaming downloads (`<a href>`) without placing a
 * long-lived wallet signature in query strings or buffering large files in JS.
 */
export function createDownloadTokenStore({
  ttlMs = DEFAULT_TOKEN_TTL_MS,
  maxTokens = DEFAULT_MAX_TOKENS,
  now = Date.now,
}: {
  ttlMs?: number;
  maxTokens?: number;
  now?: () => number;
} = {}): DownloadTokenStore {
  const tokens = new Map<string, StoredToken>();

  const prune = (currentTime: number) => {
    for (const [key, entry] of tokens) {
      if (entry.expiresAtMs <= currentTime) {
        tokens.delete(key);
      }
    }
    while (tokens.size >= maxTokens) {
      const oldest = tokens.keys().next().value;
      if (oldest === undefined) break;
      tokens.delete(oldest);
    }
  };

  return {
    issue(grant: DownloadTokenGrant): ContainerDownloadToken {
      const currentTime = now();
      prune(currentTime);
      const token = randomBytes(32).toString('base64url');
      const expiresAtMs = currentTime + ttlMs;
      tokens.set(token, { ...grant, expiresAtMs });
      return { token, expiresAt: new Date(expiresAtMs).toISOString() };
    },

    consume(token: string, jobId: string): DownloadTokenGrant | undefined {
      if (!token) return undefined;
      const entry = tokens.get(token);
      if (!entry) return undefined;
      tokens.delete(token);
      if (entry.expiresAtMs <= now() || entry.jobId !== jobId) {
        return undefined;
      }
      return {
        jobId: entry.jobId,
        op: entry.op,
        path: entry.path,
        disposition: entry.disposition,
        maxBytes: entry.maxBytes,
      };
    },
  };
}
