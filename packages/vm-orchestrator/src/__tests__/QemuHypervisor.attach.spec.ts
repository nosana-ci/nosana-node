import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

import { harness, qmpStub, serialStub, spec, vmDirs } from './hypervisorHarness.js';
import { VmNotRunningError } from '../Hypervisor.js';
import type { QemuHypervisorConfig } from '../QemuHypervisorConfig.js';

/** Boot a VM through one hypervisor (the node before its restart). */
async function booted(config: Partial<QemuHypervisorConfig> = {}) {
  const h = await harness(config);
  const instance = await h.hv().boot(spec, h.bootOptions());
  return { ...h, record: instance.record };
}

describe('QemuHypervisor.attach', () => {
  it('attaches to a running VM: reconnects QMP and the console, keeps a live bridge', async () => {
    const { host, record, hv } = await booted();
    const qmp = qmpStub();
    const sockets: string[] = [];
    const instance = await hv(
      {},
      {
        connectQmp: async (socketPath) => {
          sockets.push(socketPath);
          return qmp;
        },
        connectSerial: async (socketPath) => {
          sockets.push(socketPath);
          return serialStub();
        },
      },
    ).attach(JSON.parse(JSON.stringify(record)));

    expect(instance.record).toEqual(record);
    await instance.shutdown();
    expect(qmp.execute).toHaveBeenCalledWith('system_powerdown');
    expect(sockets).toEqual([
      path.join(record.workdir, 'qmp.sock'),
      path.join(record.workdir, 'serial.sock'),
    ]);
    expect(host.bridges()).toHaveLength(1); // not re-spawned
    await instance.destroy();
  });

  it('re-spawns a dead bridge, detached, and records its pid', async () => {
    const { host, record, hv } = await booted();
    host.exit(record.bridgePid, null, 'SIGKILL');

    const instance = await hv().attach(record);
    const bridges = host.bridges();
    expect(bridges).toHaveLength(2);
    expect(bridges[1].args).toEqual([
      'VSOCK-LISTEN:9503,reuseaddr,fork',
      `UNIX-CONNECT:${record.hostSocket}`,
    ]);
    expect(bridges[1].options.detached).toBe(true);
    expect(bridges[1].child.unref).toHaveBeenCalled();
    expect(instance.record).toEqual({ ...record, bridgePid: bridges[1].child.pid });
    await instance.destroy();
  });

  it('re-spawns the bridge when its pid now belongs to another process', async () => {
    const { host, record, hv } = await booted();
    host.recyclePid(record.bridgePid, 'sshd: root@pts/0');
    const instance = await hv().attach(record);
    expect(host.bridges()).toHaveLength(2);
    expect(instance.record.bridgePid).not.toBe(record.bridgePid);
    await instance.destroy();
    // the recycled pid was never killed
    expect(host.killPid).not.toHaveBeenCalledWith(-record.bridgePid, 'SIGKILL');
  });

  it('refuses a record whose QEMU is dead, spawning nothing', async () => {
    const { host, record, hv } = await booted();
    host.exit(record.qemuPid, 0);
    host.exit(record.bridgePid, null, 'SIGKILL');
    await expect(hv().attach(record)).rejects.toBeInstanceOf(VmNotRunningError);
    expect(host.bridges()).toHaveLength(1);
  });

  it('refuses a record whose pid is now another process (command line mismatch)', async () => {
    const { host, record, hv } = await booted();
    host.recyclePid(
      record.qemuPid,
      'qemu-system-x86_64 -drive file=/tmp/nosana-vm-other/overlay.qcow2',
    );
    const connectQmp = vi.fn();
    await expect(hv({}, { connectQmp }).attach(record)).rejects.toThrow(/is not running/);
    expect(connectQmp).not.toHaveBeenCalled();
  });

  it('destroys an attached VM: kills it, waits for it to go, frees GPU, CID and work dir', async () => {
    const { host, record, cidLockDir, workRoot, bootOptions, hv } = await booted({
      vfioGpus: ['0000:06:00.0'],
    });
    const hypervisor = hv();
    const instance = await hypervisor.attach(record);
    // The attaching process holds the VM's GPU like its own.
    await expect(hypervisor.boot(spec, bootOptions())).rejects.toThrow(
      /still held by a previous VM/,
    );

    await instance.destroy();
    expect(host.killPid).toHaveBeenCalledWith(record.qemuPid, 'SIGKILL');
    expect(host.killPid).toHaveBeenCalledWith(-record.bridgePid, 'SIGKILL');
    expect(host.procs.has(record.qemuPid)).toBe(false);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
    expect(await vmDirs(workRoot)).toEqual([]);

    const next = await hypervisor.boot(spec, bootOptions());
    expect(next.record.gpus).toEqual(['0000:06:00.0']);
    await next.destroy();
  });

  it('waitForExit on an attached VM resolves once its pid is gone', async () => {
    const { host, record, hv } = await booted();
    const instance = await hv().attach(record);
    let exited = false;
    const exit = instance.waitForExit().then((code) => {
      exited = true;
      return code;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exited).toBe(false);

    host.exit(record.qemuPid, 0);
    await expect(exit).resolves.toBeNull();
    await instance.destroy();
  });
});
