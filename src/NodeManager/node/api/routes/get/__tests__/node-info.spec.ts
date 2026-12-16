import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import type { NodeAPIRequest } from '../../../types/index.js';
import { getNodeInfoRoute } from '../node-info.js';

vi.mock('../../../../../../static/index.js', () => ({
  pkg: { version: '1.2.3-test' },
}));

function invoke(specs?: Record<string, unknown>) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const req = {
    address: 'NodeAddr11111111111111111111111111111111111',
    repository: {
      getNodeSpecs: vi.fn(() => specs),
      getImagesResources: vi.fn(() => ({ 'ubuntu:24.04': {} })),
      getVolumesResources: vi.fn(() => ({ 'vol-1': {} })),
    },
  } as unknown as NodeAPIRequest<Record<string, never>>;

  getNodeInfoRoute(req, { status } as unknown as Response);

  return { status, body: json.mock.calls[0]?.[0] };
}

describe('GET /node/info', () => {
  it('returns version under info and top-level before specs have been fetched', () => {
    const { status, body } = invoke(undefined);

    expect(status).toHaveBeenCalledWith(200);
    expect(body.version).toBe('1.2.3-test');
    expect(body.info).toEqual({ version: '1.2.3-test' });
    expect(body.resources).toEqual({
      images: ['ubuntu:24.04'],
      volumes: ['vol-1'],
    });
  });

  it('exposes the persisted host-manager metrics tree under info alongside live version', () => {
    const specs = {
      gpu: {
        cuda_driver_version: 12.6,
        devices: [{ name: 'NVIDIA RTX 4090', vram_total_mb: 24576 }],
      },
      cpu: { cpu_model: 'AMD EPYC 9654' },
      ram_gb: 128,
      disk_gb: 500,
      network: { country: 'NL', download_mbps: 900 },
      version: 'stale-version',
    };

    const { status, body } = invoke(specs);

    expect(status).toHaveBeenCalledWith(200);
    expect(body.version).toBe('1.2.3-test');
    expect(body.info).toEqual({
      ...specs,
      version: '1.2.3-test',
    });
  });
});
