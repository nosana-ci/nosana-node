import { describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';

import { VmStateManager } from '../VmStateManager.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('VmStateManager', () => {
  it('streams the serial console to the log file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vm-console-'));
    const logPath = path.join(dir, 'console.log');
    const serial = new PassThrough();
    const manager = new VmStateManager(serial, logPath);

    manager.start();
    serial.write('[    0.000000] Linux version\n');
    serial.write('cloud-init: done');
    await settle();
    expect(await fs.readFile(logPath, 'utf8')).toBe(
      '[    0.000000] Linux version\ncloud-init: done',
    );

    manager.stop();
    expect(serial.destroyed).toBe(true);
  });

  it('appends, so a reattached VM carries the same log on', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vm-console-'));
    const logPath = path.join(dir, 'console.log');
    await fs.writeFile(logPath, 'before restart\n');

    const serial = new PassThrough();
    const manager = new VmStateManager(serial, logPath);
    manager.start();
    serial.write('after restart\n');
    await settle();
    manager.stop();
    await settle();
    expect(await fs.readFile(logPath, 'utf8')).toBe(
      'before restart\nafter restart\n',
    );
  });

  it('survives a log file that cannot be written', async () => {
    const serial = new PassThrough();
    const manager = new VmStateManager(serial, '/nonexistent-dir/console.log');
    manager.start();
    serial.write('lost\n');
    await settle();
    manager.stop();
  });
});
