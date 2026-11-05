import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { readMemlockLimit } from '../memlockLimit.js';
import { tempRoot } from './hypervisorHarness.js';

describe('readMemlockLimit', () => {
  const limits = (soft: string) =>
    'Limit                     Soft Limit           Hard Limit           Units     \n' +
    'Max processes             127439               127439               processes \n' +
    `Max locked memory         ${soft}           ${soft}           bytes     \n`;

  it('reads the soft limit in bytes, Infinity when unlimited', async () => {
    const file = path.join(await tempRoot('limits-'), 'limits');
    await fs.writeFile(file, limits('4193255424'));
    expect(readMemlockLimit(file)).toBe(4193255424);
    await fs.writeFile(file, limits('unlimited'));
    expect(readMemlockLimit(file)).toBe(Infinity);
  });

  it('is undefined when the file cannot be read', () => {
    expect(readMemlockLimit('/nonexistent/limits')).toBeUndefined();
  });
});
