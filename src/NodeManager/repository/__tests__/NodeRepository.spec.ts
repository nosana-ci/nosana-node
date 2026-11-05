import { describe, expect, it, vi } from 'vitest';
import type { VmRecord } from '@nosana/vm-orchestrator';

import { NodeRepository } from '../NodeRepository.js';

vi.mock('../../monitoring/reportError.js', () => ({ reportError: vi.fn() }));

const record = (workdir: string): VmRecord => ({
  workdir,
  qemuPid: 100,
  bridgePid: 101,
  cid: 3,
  hostPort: 9503,
  apiHostPort: 40000,
  ports: [{ hostPort: 40000, guestPort: 8080 }],
  imagePath: '/cache/golden.qcow2',
  hostSocket: '/root/.nosana/jobs/job-a/host.sock',
  gpus: [],
});

describe('NodeRepository VM records', () => {
  const setup = () => {
    const db = {
      data: { resources: { images: {}, volumes: {}, containers: {}, vms: {} } },
      write: vi.fn(),
    };
    return { db, repository: new NodeRepository(db as any) };
  };

  it('keeps a VM record by job, and persists each change', () => {
    const { db, repository } = setup();
    const a = record('/work/nosana-vm-a');

    repository.setVm('job-a', a);
    expect(repository.getVm('job-a')).toEqual(a);
    expect(repository.listVms()).toEqual({ 'job-a': a });
    expect(db.write).toHaveBeenCalledTimes(1);

    const reattached = { ...a, bridgePid: 202 };
    repository.setVm('job-a', reattached);
    expect(repository.getVm('job-a')).toEqual(reattached);

    repository.deleteVm('job-a');
    expect(repository.getVm('job-a')).toBeUndefined();
    expect(repository.listVms()).toEqual({});
    expect(db.write).toHaveBeenCalledTimes(3);
  });

  it('writes nothing to delete a record it does not have', () => {
    const { db, repository } = setup();
    repository.deleteVm('job-b');
    expect(db.write).not.toHaveBeenCalled();
  });
});
