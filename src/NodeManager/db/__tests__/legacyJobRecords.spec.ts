import { describe, expect, it, vi } from 'vitest';

import { DB } from '../index.js';

const h = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
}));

vi.mock('fs');
vi.mock('../../../static/index.js', () => ({ pkg: { version: '0.0.0_TEST' } }));
vi.mock('lowdb/node', () => ({
  JSONFileSyncPreset: () => ({ data: h.data, write: vi.fn() }),
}));

describe('DB written by a node version that ran jobs itself', () => {
  it('drops the job records it kept, which are the job runtimes’ now', () => {
    const images = { 'ubuntu:24.04': { lastUsed: new Date(0), usage: 1, required: false } };
    h.data = {
      flows: { job: { id: 'job' } },
      sshKeyGrants: { job: [] },
      sshHostKeys: { job: 'pem' },
      resources: { images, volumes: {}, containers: {} },
    };

    const { data } = new DB('test').db;

    expect(data).not.toHaveProperty('flows');
    expect(data).not.toHaveProperty('sshKeyGrants');
    expect(data).not.toHaveProperty('sshHostKeys');
    expect(data.resources.images).toBe(images);
  });
});

describe('DB written before the node ran VMs', () => {
  it('loads with no VM records', () => {
    h.data = { resources: { images: {}, volumes: {}, containers: {} } };

    expect(new DB('test').db.data.resources.vms).toEqual({});
  });
});

describe('DB specs migration and persistence', () => {
  it('drops legacy local info while preserving persisted host-manager specs', () => {
    const specs = { cpu: { cpu_model: 'AMD EPYC' }, ram_gb: 64 };
    h.data = {
      info: { network: { ip: '203.0.113.10' }, ram_mb: 16384 },
      specs,
      resources: { images: {}, volumes: {}, containers: {}, vms: {} },
    };

    const { data } = new DB('test').db;

    expect(data).not.toHaveProperty('info');
    expect(data.specs).toEqual(specs);
  });
});
