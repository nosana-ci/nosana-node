import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  parseLiveAttachments,
  serializeLiveAttachments,
  type VolumeAttachment,
} from '../cloudVolumes/volumeAttachments.js';

/** Kept in the sidecar's RC directory, which only the node writes. */
const LIVE_ATTACHMENTS_FILE_NAME = 'live-attachments.json';

/**
 * Records the volume's live attachments, as they are now, for a job runtime
 * that restarts while the sidecar runs on: unlike a container label, the
 * record follows every change. Written whole and renamed into place, so a
 * crash leaves the record before the change or after it, and the last of
 * concurrent writes wins.
 */
export async function recordLiveAttachments(
  rcDir: string,
  attachments: readonly VolumeAttachment[],
): Promise<void> {
  const file = path.join(rcDir, LIVE_ATTACHMENTS_FILE_NAME);
  // Its own name per write: concurrent mounts of one volume each record it.
  const written = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(written, serializeLiveAttachments(attachments), { mode: 0o600 });
  await fs.rename(written, file);
}

/** The live attachments last recorded in `rcDir`, or none when nothing was. */
export async function readLiveAttachments(rcDir: string): Promise<VolumeAttachment[]> {
  try {
    return parseLiveAttachments(await fs.readFile(path.join(rcDir, LIVE_ATTACHMENTS_FILE_NAME), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
