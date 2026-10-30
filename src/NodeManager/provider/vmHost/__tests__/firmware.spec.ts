import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { discoverUefiBios } from '../firmware.js';
import { useTmpDirs } from './fixtures.js';

const tmpDir = useTmpDirs();

describe('discoverUefiBios', () => {
  it('returns the first candidate that exists on disk', () => {
    const present = path.join(tmpDir('nos-vmhost-'), 'OVMF.fd');
    fs.writeFileSync(present, '');
    expect(discoverUefiBios(['/nope/OVMF.fd', present])).toBe(present);
  });

  it('returns undefined when no candidate exists', () => {
    expect(discoverUefiBios(['/nope/a.fd', '/nope/b.fd'])).toBeUndefined();
  });
});
