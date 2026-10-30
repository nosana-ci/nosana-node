import fs from 'fs/promises';
import { writeSync } from 'fs';
import { describe, expect, it } from 'vitest';

import {
  delayed,
  failWith,
  gpuSpec,
  harness,
  logFd,
  never,
  qmpStub,
  serialStub,
  spec,
  vmDirs,
} from './hypervisorHarness.js';

/** Connectors that answer only after QEMU has had time to fail. */
const slowConnect = { connectQmp: delayed(qmpStub), connectSerial: delayed(serialStub) };

describe('QemuHypervisor.boot retries and cleanup', () => {
  it('allocates distinct CIDs and host ports across hypervisors sharing the registry', async () => {
    // Two hypervisor instances stand in for two co-tenant node processes: only
    // the lock directory is shared, exactly like separate processes on a host.
    const { host, cidLockDir, bootOptions, hv } = await harness();
    const a = await hv().boot(spec, bootOptions());
    const b = await hv().boot(spec, bootOptions());

    expect([a.record.cid, b.record.cid]).toEqual([3, 4]);
    expect(host.bridges()[0].args[0]).toBe('VSOCK-LISTEN:9503,reuseaddr,fork');
    expect(host.qemus()[1].args.join(' ')).toContain('vhost-vsock-pci,guest-cid=4');
    expect(host.bridges()[1].args[0]).toBe('VSOCK-LISTEN:9504,reuseaddr,fork');

    expect((await fs.readdir(cidLockDir)).sort()).toEqual(['3', '4']);
    await a.destroy();
    await b.destroy();
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('frees a VM’s CID for anyone once its QEMU is gone, even if no node destroys it', async () => {
    const { host, bootOptions, hv } = await harness();
    const a = await hv().boot(spec, bootOptions());
    // The node that booted it died; the VM then exited on its own.
    host.exit(a.record.qemuPid, 0);
    const b = await hv().boot(spec, bootOptions());
    expect(b.record.cid).toBe(3);
    await b.destroy();
  });

  it('retries with a fresh CID when the kernel reports the guest CID taken', async () => {
    const { host, cidLockDir, bootOptions, hv } = await harness();
    let qemuSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system') && ++qemuSpawns === 1) {
        failWith(
          options,
          child,
          host,
          'qemu-system-x86_64: -device vhost-vsock-pci,guest-cid=3: unable to set guest cid: Address already in use\n',
        );
      }
    };
    const instance = await hv({}, slowConnect).boot(spec, bootOptions());

    const qemus = host.qemus();
    expect(qemus).toHaveLength(2);
    expect(qemus[0].args.join(' ')).toContain('guest-cid=3');
    expect(qemus[1].args.join(' ')).toContain('guest-cid=4');
    expect(instance.record.cid).toBe(4);
    expect(await fs.readdir(cidLockDir)).toEqual(['4']);
    await instance.destroy();
  });

  it('retries with a fresh CID when the host vsock port is held (an orphan bridge)', async () => {
    const { host, bootOptions, hv } = await harness();
    let bridgeSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      if (command === 'socat' && ++bridgeSpawns === 1) {
        // socat fails its bind at once: exited by the time QEMU is connectable.
        writeSync(logFd(options), 'socat[42] E bind(): Address already in use\n');
        host.exit(child.pid, 1);
      }
    };
    const instance = await hv().boot(spec, bootOptions());

    expect(host.qemus()).toHaveLength(2);
    expect(host.bridges()[1].args[0]).toBe('VSOCK-LISTEN:9504,reuseaddr,fork');
    expect(instance.record.cid).toBe(4);
    // the first attempt's QEMU was killed, not left running
    expect(host.killPid).toHaveBeenCalledWith(host.qemus()[0].child.pid, 'SIGKILL');
    await instance.destroy();
  });

  it('retries with a fresh port when a forwarded host port was taken meanwhile', async () => {
    const { host, bootOptions, hv } = await harness();
    let qemuSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system') && ++qemuSpawns === 1) {
        failWith(
          options,
          child,
          host,
          "qemu-system-x86_64: -netdev user,id=net0,ipv6=off,hostfwd=tcp:127.0.0.1:50000-:8080: Could not set up host forwarding rule 'tcp:127.0.0.1:50000-:8080'\n",
        );
      }
    };
    const logs: string[] = [];
    const instance = await hv({}, slowConnect).boot(
      spec,
      bootOptions({ log: (m) => logs.push(m) }),
    );

    expect(instance.record).toMatchObject({ cid: 3, apiHostPort: 50001 });
    expect(logs.some((m) => /host port was taken/.test(m))).toBe(true);
    await instance.destroy();
  });

  it('retries, logging each attempt, while the GPU is still held by a previous VM', async () => {
    const { host, cidLockDir, bootOptions, hv } = await harness();
    let qemuSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      // The previous VM's VFIO device file is still open: cdev refuses the bind.
      if (command.includes('qemu-system') && ++qemuSpawns <= 2) {
        failWith(
          options,
          child,
          host,
          'qemu-system-x86_64: -device vfio-pci,host=0000:06:00.0,bus=pcie.gpu0,iommufd=iommufd0,romfile=: vfio 0000:06:00.0: error bind device fd=61 to iommufd=60: Invalid argument\n',
        );
      }
    };
    const logs: string[] = [];
    const instance = await hv({ gpuBusyRetryDelayMs: 1 }, slowConnect).boot(
      gpuSpec(['0000:06:00.0']),
      bootOptions({ log: (m) => logs.push(m) }),
    );

    expect(host.qemus()).toHaveLength(3);
    const retries = logs.filter((m) => m.includes('still held by a previous VM'));
    expect(retries).toHaveLength(2);
    expect(retries[0]).toContain('retry 1/9');
    expect(retries[1]).toContain('retry 2/9');
    expect(await fs.readdir(cidLockDir)).toHaveLength(1);
    await instance.destroy();
  });

  it('gives up with QEMU’s error once the GPU-busy retries are spent', async () => {
    const { host, cidLockDir, workRoot, bootOptions, hv } = await harness();
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system')) {
        failWith(
          options,
          child,
          host,
          'vfio 0000:06:00.0: error bind device fd=61 to iommufd=60: Invalid argument\n',
        );
      }
    };
    await expect(
      hv({ gpuBusyRetryDelayMs: 1 }, { connectQmp: never(), connectSerial: never() }).boot(
        gpuSpec(['0000:06:00.0']),
        bootOptions(),
      ),
    ).rejects.toThrow(/error bind device fd=61 to iommufd=60: Invalid argument/);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
    expect(await vmDirs(workRoot)).toEqual([]);
  });

  it('keeps the GPU reserved on destroy until the killed QEMU has been reaped', async () => {
    const { host, bootOptions, hv } = await harness();
    host.onSpawn = (command, _args, _options, child) => {
      // A dying QEMU: SIGKILL lands, but it is reaped only later.
      if (command.includes('qemu-system')) host.makeStubborn(child.pid);
    };
    const gpuVm = gpuSpec(['0000:06:00.0']);
    const hypervisor = hv();
    const first = await hypervisor.boot(gpuVm, bootOptions());
    const destroying = first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(host.killPid).toHaveBeenCalledWith(first.record.qemuPid, 'SIGKILL');
    await expect(hypervisor.boot(gpuVm, bootOptions())).rejects.toThrow(
      /still held by a previous VM/,
    );

    host.exit(first.record.qemuPid, null, 'SIGKILL');
    await destroying;
    const second = await hypervisor.boot(gpuVm, bootOptions());
    const destroyingSecond = second.destroy();
    host.exit(second.record.qemuPid, null, 'SIGKILL');
    await destroyingSecond;
  });

  it('reaps QEMU, the bridge, the work dir and the CID lock when a boot fails', async () => {
    const { host, cidLockDir, workRoot, bootOptions, hv } = await harness();
    const connectQmp = async () => {
      throw new Error('qmp never came up');
    };
    await expect(hv({}, { connectQmp }).boot(spec, bootOptions())).rejects.toThrow(
      /qmp never came up/,
    );

    const [qemu] = host.qemus();
    const [bridge] = host.bridges();
    expect(host.killPid).toHaveBeenCalledWith(qemu.child.pid, 'SIGKILL');
    expect(host.killPid).toHaveBeenCalledWith(-bridge.child.pid, 'SIGKILL');
    expect(host.procs.size).toBe(0);
    expect(await vmDirs(workRoot)).toEqual([]);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('fails with QEMU’s own output when it exits during boot', async () => {
    const { host, bootOptions, hv } = await harness();
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system')) {
        failWith(options, child, host, 'qemu-system-x86_64: cannot allocate memory\n');
      }
    };
    await expect(hv({}, { connectQmp: never() }).boot(spec, bootOptions())).rejects.toThrow(
      /QEMU exited during boot \(code 1\)\.\nqemu-system-x86_64: cannot allocate memory/,
    );
  });
});
