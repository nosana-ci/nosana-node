import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { clearDrain, drainRequested } from '../drain.js';

describe('drain', () => {
  it('is requested by the file and cleared with it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drain-'));
    expect(drainRequested(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, 'drain'), '');
    expect(drainRequested(dir)).toBe(true);
    clearDrain(dir);
    expect(drainRequested(dir)).toBe(false);
    clearDrain(dir); // nothing to clear is fine
  });
});
