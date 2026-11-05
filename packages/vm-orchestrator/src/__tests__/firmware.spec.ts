import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { discoverUefiBios } from '../firmware.js';
import { tempRoot } from './hypervisorHarness.js';

describe('discoverUefiBios', () => {
  it('returns the first candidate that exists on disk', async () => {
    const present = path.join(await tempRoot('ovmf-'), 'OVMF.fd');
    await fs.writeFile(present, '');
    expect(discoverUefiBios(['/nope/OVMF.fd', present])).toBe(present);
  });

  it('returns undefined when no candidate exists', () => {
    expect(discoverUefiBios(['/nope/a.fd', '/nope/b.fd'])).toBeUndefined();
  });
});
