import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readJson } from '../../utils/files.js';
import { FileResourceRecords } from '../FileResourceRecords.js';
import type { ResourceCacheChanges, ResourceCacheSnapshot } from '../records.js';

const AT = new Date(0);

const snapshot = (): ResourceCacheSnapshot => ({
  images: { ubuntu: { lastUsed: AT, usage: 3, required: false } },
  volumes: {
    'hf:org/model': { volume: 'v1', lastUsed: AT, usage: 1, required: false },
  },
  marketImages: [],
  marketVolumes: [],
});

describe('FileResourceRecords', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-'));
    file = path.join(dir, 'resources.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('answers the node’s records, and writes down only what it changes', () => {
    const records = new FileResourceRecords(snapshot(), file);

    expect(records.getImageResource('ubuntu')?.usage).toBe(3);
    expect(fs.existsSync(file)).toBe(false);

    records.updateImageResource('ubuntu', { usage: 4 });
    records.updateVolumeResource('s3:new', { volume: 'v2', pending: true });
    records.deleteVolumeResource('hf:org/model');

    const changes = readJson<ResourceCacheChanges>(file)!;
    expect(Object.keys(changes.images)).toEqual(['ubuntu']);
    expect(changes.images.ubuntu).toMatchObject({ usage: 4, required: false });
    expect(changes.volumes).toEqual({
      's3:new': { volume: 'v2', pending: true },
      'hf:org/model': null,
    });
    expect(records.getVolumeResource('hf:org/model')).toBeUndefined();
  });

  it('keeps what an earlier run of the sidecar changed', () => {
    const before = new FileResourceRecords(snapshot(), file);
    before.updateVolumeResource('s3:new', { volume: 'v2' });
    before.deleteVolumeResource('hf:org/model');

    const after = new FileResourceRecords(snapshot(), file);

    expect(after.getVolumeResource('s3:new')?.volume).toBe('v2');
    expect(after.getVolumeResource('hf:org/model')).toBeUndefined();
    after.updateImageResource('ubuntu', { usage: 4 });
    expect(Object.keys(readJson<ResourceCacheChanges>(file)!.volumes)).toEqual([
      's3:new',
      'hf:org/model',
    ]);
  });

  it('lists resources and persists image deletions across restarts', () => {
    const before = new FileResourceRecords(snapshot(), file);
    expect(Object.keys(before.listImageResources())).toEqual(['ubuntu']);
    expect(Object.keys(before.listVolumeResources())).toEqual(['hf:org/model']);

    before.deleteImageResource('ubuntu');
    expect(before.getImageResource('ubuntu')).toBeUndefined();
    expect(readJson<ResourceCacheChanges>(file)?.images.ubuntu).toBeNull();

    const after = new FileResourceRecords(snapshot(), file);
    expect(after.getImageResource('ubuntu')).toBeUndefined();
    expect(after.listImageResources()).toEqual({});
  });
});
