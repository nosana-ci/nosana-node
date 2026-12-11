import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import type { Flow } from '@nosana/kit';

import type { FlowRepository } from '../../ports/index.js';
import { trackEndpointHealth } from '../trackEndpointHealth.js';

const job = 'job-1';
const payload = { id: 'api', flowId: job, port: 8000 };

/** An op exposing one endpoint on port 8000, wired to its health events. */
function tracked(getFlow?: () => Flow) {
  const emitter = new EventEmitter();
  const updateflowStateSecret = vi.fn();
  const repository = {
    getFlow:
      getFlow ??
      (() =>
        ({
          state: {
            secrets: {
              [job]: {
                api: { opID: 'serve', port: 8000, url: 'u', status: 'ONLINE' },
              },
            },
          },
        }) as unknown as Flow),
    updateflowStateSecret,
  } as unknown as FlowRepository;
  const announced = vi.fn();
  const logs: string[] = [];
  emitter.on('flow:secrets-updated', announced);
  emitter.on('log', (message) => logs.push(String(message)));

  trackEndpointHealth(emitter, repository, job, 'serve');
  return { emitter, updateflowStateSecret, announced, logs };
}

const statusWritten = (update: ReturnType<typeof vi.fn>) =>
  update.mock.lastCall?.[1][job].api.status;

describe('trackEndpointHealth', () => {
  it('marks the endpoint offline on a continuous failure, and announces it', () => {
    const { emitter, updateflowStateSecret, announced } = tracked();

    emitter.emit('healthcheck:continuous:failure', payload);

    expect(statusWritten(updateflowStateSecret)).toBe('OFFLINE');
    expect(announced).toHaveBeenCalledWith({ flowId: job, opId: 'serve' });
  });

  it('marks the endpoint online again once it recovers', () => {
    const { emitter, updateflowStateSecret } = tracked();

    emitter.emit('healthcheck:continuous:recovered', payload);

    expect(statusWritten(updateflowStateSecret)).toBe('ONLINE');
  });

  it('logs a status it could not record instead of throwing', () => {
    const { emitter, logs } = tracked(() => {
      throw new Error('store unavailable');
    });

    emitter.emit('healthcheck:continuous:failure', payload);

    expect(logs.some((log) => log.includes('store unavailable'))).toBe(true);
  });
});
