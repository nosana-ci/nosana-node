import { describe, expect, it, vi } from 'vitest';

import { hostAuthHeaders } from '../hostPorts.js';

describe('the sidecar’s ports onto the node', () => {
  it('signs logistics requests with the node’s header', async () => {
    const host = { signAuth: vi.fn().mockResolvedValue('message:signature:time') };

    const headers = await hostAuthHeaders(host as any).generateHeader('anything', {
      includeTime: false,
    });

    expect(headers.get('Authorization')).toBe('message:signature:time');
  });
});
