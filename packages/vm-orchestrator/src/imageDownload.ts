import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Download a URL to a file. Injectable for tests. */
export type DownloadLike = (url: string, dest: string) => Promise<void>;
/** Fetch the sha256 published for an image, undefined when none is. Injectable for tests. */
export type FetchChecksumLike = (url: string) => Promise<string | undefined>;

/** Download a URL to a file over HTTP(S). */
export async function downloadToFile(url: string, dest: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`failed to download '${url}': HTTP ${res.status}`);
  }
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest));
}

/**
 * Fetch the sha256 hex published alongside an image as `<url>.sha256`. Returns
 * undefined when none is published (404 / network error) so unverified upstream
 * URLs still resolve. Accepts both a bare digest and `sha256sum` output
 * (`<hex>  <name>`).
 */
export async function fetchPublishedSha256(url: string): Promise<string | undefined> {
  let res: Response;
  try {
    res = await fetch(`${url}.sha256`);
  } catch {
    return undefined;
  }
  if (!res.ok) return undefined;
  const digest = (await res.text()).trim().split(/\s+/)[0]?.toLowerCase();
  return digest && SHA256_HEX_PATTERN.test(digest) ? digest : undefined;
}

/** The sha256 hex of a file's contents. */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** The sidecar file a cached image's verified sha256 is recorded in. */
export function digestPath(imagePath: string): string {
  return `${imagePath}.sha256`;
}

/**
 * The sha256 recorded for a cached image at download time. Falls back to
 * hashing the file when none was recorded (a node warmed by an older
 * resolver), so it still detects a same-URL re-publish.
 */
export async function cachedDigest(imagePath: string): Promise<string> {
  const recorded = await fs.readFile(digestPath(imagePath), 'utf8').catch(() => '');
  if (SHA256_HEX_PATTERN.test(recorded.trim())) return recorded.trim();
  return sha256File(imagePath);
}

/**
 * Download `url` to `imagePath`: to a temp path of our own first, published
 * into the cache only once complete and (when `expected` is given) verified,
 * so a partial or tampered file is never served as a cache hit, and a broken
 * lock costs a duplicate download, never a clobber. The verified digest is
 * recorded so the next resolve detects a re-publish without re-hashing.
 */
export async function downloadVerified(
  download: DownloadLike,
  url: string,
  imagePath: string,
  expected: string | undefined,
): Promise<void> {
  const tmpPath = `${imagePath}.part.${process.pid}`;
  try {
    await download(url, tmpPath);
    if (expected) await verifySha256(url, tmpPath, expected);
    await fs.rename(tmpPath, imagePath);
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
  }
  if (expected) await fs.writeFile(digestPath(imagePath), expected).catch(() => undefined);
}

async function verifySha256(url: string, filePath: string, expected: string): Promise<void> {
  const actual = await sha256File(filePath);
  if (actual !== expected) {
    throw new Error(`checksum mismatch for '${url}': expected ${expected}, got ${actual}`);
  }
}
