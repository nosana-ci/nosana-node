import { isValidVolumeTarget, volumeTargetsOverlap } from '@nosana/types';

/** Where one operation sees a volume. */
export type OpVolumeTarget = {
  opId: string;
  /** Absolute path in the operation's container. */
  target: string;
  readonly: boolean;
};

/**
 * How an operation came to have a volume: `definition` when its container was
 * created with it (a container runtime bind), `live` when the volume was
 * mounted into its running container (volume-bind), which only that container
 * keeps: one created for the operation later gets what its definition gives.
 */
export type VolumeAttachmentKind = 'definition' | 'live';

export type VolumeAttachment = OpVolumeTarget & { kind: VolumeAttachmentKind };

/** Public view of where an operation sees a mounted volume. */
export type MountedVolumeOpView = {
  id: string;
  target: string;
  readonly: boolean;
};

/** Public view of a mounted cloud volume (never contains credentials). */
export type MountedVolumeView = {
  name: string;
  type: 's3';
  mountedAt?: string;
  ops: MountedVolumeOpView[];
};

/** `attachments` with `attachment` in place of any other of its operation. */
export function withAttachment(
  attachments: readonly VolumeAttachment[],
  attachment: VolumeAttachment,
): VolumeAttachment[] {
  return sortByOp([...withoutOp(attachments, attachment.opId), attachment]);
}

/** `attachments` without those of `opId`. */
export function withoutOp(
  attachments: readonly VolumeAttachment[],
  opId: string,
): VolumeAttachment[] {
  return attachments.filter((attachment) => attachment.opId !== opId);
}

/** True when `attachments` put the volume exactly where `targets` ask, however each came. */
export function haveSameTargets(
  attachments: readonly OpVolumeTarget[],
  targets: readonly OpVolumeTarget[],
): boolean {
  const a = sortByOp(attachments);
  const b = sortByOp(targets);
  return (
    a.length === b.length &&
    a.every(
      (left, i) =>
        left.opId === b[i]?.opId && left.target === b[i]?.target && left.readonly === b[i]?.readonly,
    )
  );
}

/** The first of `incoming` that lands on, over or under one of `existing` in the same operation. */
export function findOverlappingTarget(
  existing: readonly OpVolumeTarget[],
  incoming: readonly OpVolumeTarget[],
): OpVolumeTarget | undefined {
  return incoming.find((next) =>
    existing.some(
      (current) => current.opId === next.opId && volumeTargetsOverlap(current.target, next.target),
    ),
  );
}

/** The live attachments, as recorded for a restarted job runtime to recover (see liveAttachmentsRecord). */
export function serializeLiveAttachments(attachments: readonly VolumeAttachment[]): string {
  return JSON.stringify(
    sortByOp(attachments.filter(({ kind }) => kind === 'live')).map(({ opId, target, readonly }) => ({
      id: opId,
      target,
      readonly,
    })),
  );
}

/** Restores recorded live attachments, warning about and dropping malformed entries. */
export function parseLiveAttachments(raw: string | undefined): VolumeAttachment[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('Ignoring an unparseable record of live volume attachments');
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn('Ignoring a malformed record of live volume attachments (expected a JSON array)');
    return [];
  }
  const attachments: VolumeAttachment[] = [];
  for (const entry of parsed) {
    const attachment = parseRecordEntry(entry);
    if (attachment) attachments.push(attachment);
    else console.warn('Ignoring a malformed entry in the record of live volume attachments');
  }
  return sortByOp(attachments);
}

/** Projects attachments into the public Job API view. */
export function toMountedVolumeOpViews(
  attachments: readonly VolumeAttachment[],
): MountedVolumeOpView[] {
  return sortByOp(attachments).map(({ opId, target, readonly }) => ({ id: opId, target, readonly }));
}

function parseRecordEntry(entry: unknown): VolumeAttachment | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { id, target, readonly } = entry as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0 || typeof readonly !== 'boolean') return undefined;
  if (!isValidVolumeTarget(target)) return undefined;
  return { opId: id, target, readonly, kind: 'live' };
}

function sortByOp<T extends OpVolumeTarget>(attachments: readonly T[]): T[] {
  return [...attachments].sort((a, b) => a.opId.localeCompare(b.opId));
}
