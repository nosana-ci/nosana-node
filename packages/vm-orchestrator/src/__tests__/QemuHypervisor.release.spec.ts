import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

import { harness, spec, vmDirs } from './hypervisorHarness.js';
import type { QemuHypervisorConfig } from '../QemuHypervisorConfig.js';

/** A VM booted by the node before its restart, whose QEMU has since gone. */
async function dead(config: Partial<QemuHypervisorConfig> = {}) {
  const h = await harness(config);
  const instance = await h.hv().boot(spec, h.bootOptions());
  const { record } = instance;
  h.host.exit(record.qemuPid, null, 'SIGKILL');
  return { ...h, record };
}

describe('QemuHypervisor.isRunning', () => {
  it('tells a running QEMU from a dead one or a recycled pid', async () => {
    const { host, bootOptions, hv } = await harness();
    const hypervisor = hv();
    const a = await hypervisor.boot(spec, bootOptions());
    const b = await hypervisor.boot(spec, bootOptions());
    expect(await hypervisor.isRunning(a.record)).toBe(true);

    host.exit(a.record.qemuPid, 0);
    host.recyclePid(b.record.qemuPid, 'sshd: root@pts/0');
    expect(await hypervisor.isRunning(a.record)).toBe(false);
    expect(await hypervisor.isRunning(b.record)).toBe(false);
    await a.destroy();
    await b.destroy();
  });
});

describe('QemuHypervisor.release', () => {
  it('kills the bridge it left, frees its CID lock and removes its work dir', async () => {
    const { host, record, cidLockDir, workRoot, hv } = await dead();

    await hv().release(record);

    expect(host.killPid).toHaveBeenCalledWith(-record.bridgePid, 'SIGKILL');
    expect(await fs.readdir(cidLockDir)).toEqual([]);
    expect(await vmDirs(workRoot)).toEqual([]);
  });

  it('leaves alone a bridge pid that now belongs to another process', async () => {
    const { host, record, hv } = await dead();
    host.recyclePid(record.bridgePid, 'sshd: root@pts/0');

    await hv().release(record);

    expect(host.killPid).not.toHaveBeenCalled();
    expect(host.procs.has(record.bridgePid)).toBe(true);
  });

  it('frees the CID lock only while the dead QEMU still owns it', async () => {
    const { record, cidLockDir, hv } = await dead();
    // Reclaimed meanwhile by another node's VM.
    const lock = path.join(cidLockDir, String(record.cid));
    await fs.writeFile(lock, JSON.stringify({ pid: process.pid }));

    await hv().release(record);

    expect(JSON.parse(await fs.readFile(lock, 'utf8'))).toEqual({ pid: process.pid });
  });

  it('frees the GPUs the VM held in this process’s pool', async () => {
    const { host, cidLockDir, bootOptions, hv } = await harness({ vfioGpus: ['0000:06:00.0'] });
    const hypervisor = hv();
    const first = await hypervisor.boot(spec, bootOptions());
    host.exit(first.record.qemuPid, null, 'SIGKILL');
    await expect(hypervisor.boot(spec, bootOptions())).rejects.toThrow(
      /still held by a previous VM/,
    );

    await hypervisor.release(first.record);

    const next = await hypervisor.boot(spec, bootOptions());
    expect(next.record.gpus).toEqual(['0000:06:00.0']);
    await next.destroy();
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('refuses a VM whose QEMU still runs', async () => {
    const h = await harness();
    const instance = await h.hv().boot(spec, h.bootOptions());

    await expect(h.hv().release(instance.record)).rejects.toThrow(/still running/);
    expect(h.host.killPid).not.toHaveBeenCalled();
    await instance.destroy();
  });
});

describe('QemuHypervisor.sweepWorkDirs', () => {
  it('sweeps its work root, listing processes through its system', async () => {
    const { workRoot, hv } = await harness();
    const orphan = path.join(workRoot, 'nosana-vm-orphan');
    await fs.mkdir(orphan);
    await fs.writeFile(path.join(orphan, 'overlay.qcow2'), '');
    const at = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(orphan, at, at);
    const commandLines = vi.fn(async () => []);

    await hv({}, { commandLines }).sweepWorkDirs([]);

    expect(commandLines).toHaveBeenCalledOnce();
    expect(await vmDirs(workRoot)).toEqual([]);
  });
});
