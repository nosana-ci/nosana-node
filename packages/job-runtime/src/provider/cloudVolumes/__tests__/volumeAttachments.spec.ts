import { describe, expect, it, vi } from 'vitest';

import {
  findOverlappingTarget,
  haveSameTargets,
  parseLiveAttachments,
  serializeLiveAttachments,
  toMountedVolumeOpViews,
  withAttachment,
  withoutOp,
  type VolumeAttachment,
} from '../volumeAttachments.js';

const live = (opId: string, target: string, readonly = false): VolumeAttachment => ({
  opId,
  target,
  readonly,
  kind: 'live',
});
const definition = (opId: string, target: string, readonly = false): VolumeAttachment => ({
  ...live(opId, target, readonly),
  kind: 'definition',
});

describe('volumeAttachments', () => {
  it('keeps one attachment per op, the latest replacing the earlier', () => {
    const attachments = [live('trainer', '/data'), live('eval', '/data', true)];
    expect(withAttachment(attachments, definition('trainer', '/home/data'))).toEqual([
      live('eval', '/data', true),
      definition('trainer', '/home/data'),
    ]);
    expect(withoutOp(attachments, 'trainer')).toEqual([live('eval', '/data', true)]);
  });

  it('compares targets however each attachment came', () => {
    const attachments = [definition('trainer', '/data'), live('eval', '/data', true)];
    const evalTarget = { opId: 'eval', target: '/data', readonly: true };
    const trainerTarget = { opId: 'trainer', target: '/data', readonly: false };
    expect(haveSameTargets(attachments, [trainerTarget, evalTarget])).toBe(true);
    expect(haveSameTargets(attachments, [trainerTarget])).toBe(false);
    expect(haveSameTargets(attachments, [evalTarget, { ...trainerTarget, readonly: true }])).toBe(false);
  });

  it('finds overlapping targets only within one op', () => {
    const existing = [live('trainer', '/home/data')];
    expect(findOverlappingTarget(existing, [live('trainer', '/home/data/sub')])).toEqual(
      live('trainer', '/home/data/sub'),
    );
    expect(findOverlappingTarget(existing, [live('trainer', '/home/datasets')])).toBeUndefined();
    expect(findOverlappingTarget(existing, [live('eval', '/home/data')])).toBeUndefined();
  });

  it('round-trips only the live attachments through their record, dropping malformed entries', () => {
    const attachments = [live('trainer', '/data'), definition('eval', '/models'), live('a', '/x', true)];
    expect(parseLiveAttachments(serializeLiveAttachments(attachments))).toEqual([
      live('a', '/x', true),
      live('trainer', '/data'),
    ]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(parseLiveAttachments(undefined)).toEqual([]);
    expect(parseLiveAttachments('not-json')).toEqual([]);
    expect(parseLiveAttachments('{"not":"array"}')).toEqual([]);
    expect(
      parseLiveAttachments(
        JSON.stringify([
          { id: 'trainer', target: '/ok', readonly: false },
          { id: 'bad', target: '/proc/escape', readonly: false },
          { id: 'relative', target: 'data', readonly: false },
        ]),
      ),
    ).toEqual([live('trainer', '/ok')]);
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('shows each attachment as the Job API does', () => {
    expect(toMountedVolumeOpViews([live('trainer', '/data'), definition('eval', '/m', true)])).toEqual([
      { id: 'eval', target: '/m', readonly: true },
      { id: 'trainer', target: '/data', readonly: false },
    ]);
  });
});
