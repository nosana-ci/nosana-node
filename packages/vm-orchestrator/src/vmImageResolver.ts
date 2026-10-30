import fs from 'fs/promises';
import path from 'path';

import { cachedImagePath, lockVmImage } from './imageCache.js';
import {
  cachedDigest,
  downloadToFile,
  downloadVerified,
  fetchPublishedSha256,
  type DownloadLike,
  type FetchChecksumLike,
} from './imageDownload.js';
import { pathExists } from './util.js';

export interface VmImageResolverOptions {
  /** Where downloaded images are cached. */
  cacheDir: string;
  /** URL downloader; injectable so the resolver is testable without the network. */
  download?: DownloadLike;
  /**
   * Fetch the published sha256 hex for an https image (the sibling
   * `<url>.sha256` publish.sh writes), or undefined when none is published.
   * Injectable so the resolver is testable without the network.
   */
  fetchChecksum?: FetchChecksumLike;
}

/** The network side of resolving an image. */
interface ImageSources {
  download: DownloadLike;
  fetchChecksum: FetchChecksumLike;
}

/**
 * Resolve a VM `image` reference to a local disk-image path: a local path is
 * passed straight through (for dev); an `http(s)://` URL is downloaded,
 * verified against its published sha256 when there is one, and cached in
 * `cacheDir`.
 */
export function createVmImageResolver(
  opts: VmImageResolverOptions,
): (image: string) => Promise<string> {
  const { cacheDir, download = downloadToFile, fetchChecksum = fetchPublishedSha256 } = opts;
  return async (image: string): Promise<string> => {
    if (isLocalPath(image)) return image;
    if (!/^https?:\/\//i.test(image)) {
      throw new Error(`unsupported VM image '${image}': expected a local path or an https URL`);
    }
    return resolveUrl(image, cachedImagePath(cacheDir, image), { download, fetchChecksum });
  };
}

/**
 * The cached copy of an image URL, downloaded when missing or stale. Node
 * processes on a host share the cache: one downloads under the image's lock
 * while the others wait, then they take its verified copy instead of racing
 * it for the same temp file.
 */
async function resolveUrl(url: string, imagePath: string, sources: ImageSources): Promise<string> {
  // The published checksum is the source of truth for freshness: fetched up
  // front so a cache hit is validated against the cached bytes, which is what
  // detects a same-URL re-publish.
  const expected = await sources.fetchChecksum(url);
  if (await isCacheFresh(imagePath, expected)) return imagePath;
  await fs.mkdir(path.dirname(imagePath), { recursive: true });
  const release = await lockVmImage(imagePath);
  try {
    if (await isCacheFresh(imagePath, expected)) return imagePath;
    await downloadVerified(sources.download, url, imagePath, expected);
    return imagePath;
  } finally {
    await release();
  }
}

/**
 * Is the cached image there and, when a checksum is published, the published
 * bytes? With no published checksum a stale cache cannot be told from a fresh
 * one, so presence is enough.
 */
async function isCacheFresh(imagePath: string, expected: string | undefined): Promise<boolean> {
  if (!(await pathExists(imagePath))) return false;
  if (!expected) return true;
  return (await cachedDigest(imagePath)) === expected;
}

function isLocalPath(image: string): boolean {
  return image.startsWith('/') || image.startsWith('./') || image.startsWith('../');
}
