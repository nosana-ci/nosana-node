import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { followFile } from '../followFile.js';

describe('followFile', () => {
  let dir: string;
  let file: string;

  /** Waits until `check` holds, for up to a second. */
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
    file = path.join(dir, 'console.log');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('follows the file from its start as it grows, after it is removed too', async () => {
    fs.writeFileSync(file, '[    0.000000] Linux version\n');
    let text = '';

    const stop = followFile({ file, onText: (chunk) => (text += chunk), pollMs: 5 });
    await until(() => text.includes('Linux'));
    fs.appendFileSync(file, '\u001e{"type":"entry"}\r\n');
    // A UTF-8 character split across two writes comes out whole.
    const euro = Buffer.from('€\n');
    fs.appendFileSync(file, euro.subarray(0, 1));
    await until(() => text.includes('entry'));
    fs.appendFileSync(file, euro.subarray(1));
    await until(() => text.includes('€'));
    // Removing the file unlinks it; the last of it is still read.
    fs.appendFileSync(file, 'reboot: Power down\n');
    fs.rmSync(dir, { recursive: true, force: true });
    await until(() => text.includes('Power down'));
    stop();

    expect(text).toBe(
      '[    0.000000] Linux version\n\u001e{"type":"entry"}\r\n€\nreboot: Power down\n',
    );
  });

  it('waits for a file not written yet, and stops when told', async () => {
    const onText = vi.fn();

    const stop = followFile({ file, onText, pollMs: 5 });
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(file, 'boot\n');
    await until(() => onText.mock.calls.length > 0);
    expect(onText).toHaveBeenCalledWith('boot\n');

    stop();
    await new Promise((r) => setTimeout(r, 20));
    fs.appendFileSync(file, 'after\n');
    await new Promise((r) => setTimeout(r, 30));
    expect(onText).toHaveBeenCalledTimes(1);
  });
});
