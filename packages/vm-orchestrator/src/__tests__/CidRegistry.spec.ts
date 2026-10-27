import { describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { CidRegistry, isPidAlive } from '../CidRegistry.js';

const freshDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'cid-registry-'));

/** A PID no real process has (beyond pid_max), so liveness probes say dead. */
const DEAD_PID = 999999999;

describe('CidRegistry', () => {
  it('hands out distinct CIDs to registries sharing a directory', async () => {
    // Two instances stand in for two node processes on one host: nothing is
    // shared but the lock directory.
    const dir = await freshDir();
    const a = new CidRegistry({ dir });
    const b = new CidRegistry({ dir });

    expect(await a.claim()).toBe(3);
    expect(await b.claim()).toBe(4);
    expect(await a.claim()).toBe(5);
  });

  it('frees a released CID for the next claim', async () => {
    const dir = await freshDir();
    const a = new CidRegistry({ dir });
    const b = new CidRegistry({ dir });

    const cid = await a.claim();
    await a.release(cid);
    expect(await b.claim()).toBe(cid);
  });

  it('reclaims a lock whose recorded owner is dead', async () => {
    const dir = await freshDir();
    await fs.writeFile(path.join(dir, '3'), JSON.stringify({ pid: DEAD_PID }));

    const registry = new CidRegistry({ dir });
    expect(await registry.claim()).toBe(3);
  });

  it('respects a lock held by a live process', async () => {
    const dir = await freshDir();
    await fs.writeFile(path.join(dir, '3'), JSON.stringify({ pid: process.pid }));

    const registry = new CidRegistry({ dir });
    expect(await registry.claim()).toBe(4);
  });

  it('reclaims an unreadable lockfile as a crash leftover', async () => {
    const dir = await freshDir();
    await fs.writeFile(path.join(dir, '3'), 'not json');

    const registry = new CidRegistry({ dir });
    expect(await registry.claim()).toBe(3);
  });

  it('honours the configured base CID', async () => {
    const dir = await freshDir();
    const registry = new CidRegistry({ dir, baseCid: 100 });
    expect(await registry.claim()).toBe(100);
  });

  it('claim skips blacklisted CIDs', async () => {
    const dir = await freshDir();
    const registry = new CidRegistry({ dir });
    expect(await registry.claim((cid) => cid === 3)).toBe(4);
  });

  it('release does not remove a lock another process reclaimed', async () => {
    const dir = await freshDir();
    const registry = new CidRegistry({ dir });
    const cid = await registry.claim();
    // Simulate another node having (wrongly) judged us dead and reclaimed it.
    const lockPath = path.join(dir, String(cid));
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid + 1 }));

    await registry.release(cid);
    const kept = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    expect(kept.pid).toBe(process.pid + 1);
  });

  it('transfers a claimed CID to another owner pid, live as long as it is', async () => {
    const dir = await freshDir();
    const qemuPid = 4242;
    let qemuAlive = true;
    const isAlive = (pid: number) =>
      pid === process.pid || (pid === qemuPid && qemuAlive);
    const a = new CidRegistry({ dir, isPidAlive: isAlive });
    const b = new CidRegistry({ dir, isPidAlive: isAlive });

    const cid = await a.claim();
    await a.transfer(cid, qemuPid);
    const lock = JSON.parse(await fs.readFile(path.join(dir, String(cid)), 'utf8'));
    expect(lock.pid).toBe(qemuPid);
    // A plain release by the claimer no longer frees it: it is the owner's now.
    await a.release(cid);
    expect(await b.claim()).toBe(cid + 1);

    // Once the owner is gone, the lock is a leftover anyone reclaims.
    qemuAlive = false;
    expect(await b.claim()).toBe(cid);
  });

  it('releases a transferred CID by its owner pid, from any registry', async () => {
    const dir = await freshDir();
    const a = new CidRegistry({ dir });
    const cid = await a.claim();
    await a.transfer(cid, 4242);

    // Another process (the node that attached to the VM) releases it.
    const b = new CidRegistry({ dir });
    await b.release(cid, 4243);
    expect(await fs.readdir(dir)).toEqual([String(cid)]);
    await b.release(cid, 4242);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('release of an unclaimed CID is a no-op', async () => {
    const dir = await freshDir();
    const registry = new CidRegistry({ dir });
    await registry.release(3);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('leaves no temp files behind after claims', async () => {
    const dir = await freshDir();
    const registry = new CidRegistry({ dir });
    await registry.claim();
    await registry.claim();
    const entries = await fs.readdir(dir);
    expect(entries.sort()).toEqual(['3', '4']);
  });
});

describe('isPidAlive', () => {
  it('sees the current process as alive and a beyond-pid_max PID as dead', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(DEAD_PID)).toBe(false);
  });
});
