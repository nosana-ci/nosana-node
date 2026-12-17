import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
} from '../rcloneConfig.js';
import {
  assertHotVolumeReservation,
  findOverlappingOpTarget,
  isStagingPathConflict,
  isValidVolumeTarget,
  opStagingDirKey,
  parseOpTargetsLabel,
  pruneEmptyTargetParents,
  serializeOpTargetsLabel,
  targetsOverlap,
} from '../rcloneOpTargets.js';

describe('rcloneOpTargets', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('detects staging path conflicts accurately', () => {
    expect(isStagingPathConflict('/mnt/nosana/volumes')).toBe(true);
    expect(isStagingPathConflict('/mnt/nosana/volumes/')).toBe(true);
    expect(isStagingPathConflict('/mnt/nosana/volumes/datasets')).toBe(true);
    expect(isStagingPathConflict('/mnt/nosana/volumes2')).toBe(false);
    expect(isStagingPathConflict('/data')).toBe(false);
  });

  it('validates relative volume targets and rejects unsafe paths', () => {
    for (const valid of ['datasets', 'models/v2', 'a_1/b-2/c.3']) {
      expect(isValidVolumeTarget(valid)).toBe(true);
    }
    for (const invalid of [
      '',
      '/datasets',
      'datasets/',
      'a//b',
      '.',
      '..',
      'a/../b',
      'a/./b',
      'bad space',
      'a/'.repeat(65) + 'z',
      'a'.repeat(64),
      null,
      123,
    ]) {
      expect(isValidVolumeTarget(invalid)).toBe(false);
    }
  });

  it('checks target overlaps without false positives on shared prefixes', () => {
    expect(targetsOverlap('datasets', 'datasets')).toBe(true);
    expect(targetsOverlap('datasets', 'datasets/sub')).toBe(true);
    expect(targetsOverlap('datasets/sub', 'datasets')).toBe(true);
    expect(targetsOverlap('a', 'ab')).toBe(false);
    expect(targetsOverlap('ab', 'a')).toBe(false);
    expect(targetsOverlap('models/v1', 'models/v2')).toBe(false);
  });

  it('round-trips op targets via container label and warns on malformed labels', () => {
    const ops = [
      { id: 'trainer', target: 'datasets', opDirKey: opStagingDirKey('trainer'), readonly: false },
      { id: 'evaluator', target: 'models/eval', opDirKey: opStagingDirKey('evaluator'), readonly: true },
    ];
    const encoded = serializeOpTargetsLabel(ops);
    expect(parseOpTargetsLabel(encoded)).toEqual([ops[1], ops[0]]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(parseOpTargetsLabel('not-json')).toEqual([]);
    expect(parseOpTargetsLabel('{"not":"array"}')).toEqual([]);
    expect(
      parseOpTargetsLabel(
        JSON.stringify([
          { id: 'trainer', target: 'ok', readonly: false },
          { id: 'bad', target: '../escape', readonly: false },
        ]),
      ),
    ).toEqual([
      { id: 'trainer', target: 'ok', opDirKey: opStagingDirKey('trainer'), readonly: false },
    ]);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it('enforces maxHotVolumes cap and op-target overlaps in assertHotVolumeReservation', () => {
    const trainerA = {
      id: 'trainer',
      target: 'datasets',
      opDirKey: opStagingDirKey('trainer'),
      readonly: false,
    };
    const trainerNested = {
      id: 'trainer',
      target: 'datasets/sub',
      opDirKey: opStagingDirKey('trainer'),
      readonly: true,
    };
    const evalSameTarget = {
      id: 'evaluator',
      target: 'datasets',
      opDirKey: opStagingDirKey('evaluator'),
      readonly: true,
    };

    expect(findOverlappingOpTarget([trainerA], [trainerNested])).toEqual({
      opId: 'trainer',
      target: 'datasets/sub',
    });
    expect(findOverlappingOpTarget([trainerA], [evalSameTarget])).toBeUndefined();

    // Overlap with another volume -> 409 conflict
    expect(() =>
      assertHotVolumeReservation({
        key: 'api:volB',
        volumeName: 'volB',
        incomingOps: [trainerNested],
        maxHotVolumes: 10,
        existingEntries: [{ key: 'api:volA', ops: [trainerA] }],
      }),
    ).toThrow(RcloneVolumeConflictError);

    // Same key does not conflict with itself (idempotent retry)
    expect(() =>
      assertHotVolumeReservation({
        key: 'api:volA',
        volumeName: 'volA',
        incomingOps: [trainerA],
        maxHotVolumes: 1,
        existingEntries: [{ key: 'api:volA', ops: [trainerA] }],
      }),
    ).not.toThrow();

    // Exceeding cap -> 429 limit error
    expect(() =>
      assertHotVolumeReservation({
        key: 'api:volB',
        volumeName: 'volB',
        incomingOps: [evalSameTarget],
        maxHotVolumes: 1,
        existingEntries: [{ key: 'api:volA', ops: [trainerA] }],
      }),
    ).toThrow(RcloneVolumeLimitError);
  });

  it('prunes empty nested parent directories while preserving sibling dirs and opStagingRoot', async () => {
    const opRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-prune-'));
    tempDirs.push(opRoot);
    const nested = path.join(opRoot, 'models', 'v2', 'data');
    const sibling = path.join(opRoot, 'models', 'keep');
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(sibling, { recursive: true });
    await fs.rmdir(nested);

    await pruneEmptyTargetParents(nested, opRoot);

    await expect(fs.stat(path.join(opRoot, 'models', 'v2'))).rejects.toThrow();
    await expect(fs.stat(sibling)).resolves.toBeDefined();
    await expect(fs.stat(opRoot)).resolves.toBeDefined();

    // Removing the sibling and pruning again removes `models` but leaves `opRoot`.
    await fs.rmdir(sibling);
    await pruneEmptyTargetParents(sibling, opRoot);
    await expect(fs.stat(path.join(opRoot, 'models'))).rejects.toThrow();
    await expect(fs.stat(opRoot)).resolves.toBeDefined();
  });
});
