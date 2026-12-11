import type { EventEmitter } from 'events';

import type { FlowRepository, HealthcheckPayload } from '../ports/index.js';
import { setEndpointStatus } from './setEndpointStatus.js';

/**
 * Keeps an operation's endpoint status in step with its continuous health
 * checks: offline once they count the service as down, and back online once
 * every check on the port passes.
 */
export function trackEndpointHealth(
  emitter: EventEmitter,
  repository: FlowRepository,
  job: string,
  opId: string,
): void {
  const markEndpoint =
    (status: 'ONLINE' | 'OFFLINE') => (payload: HealthcheckPayload) => {
      try {
        const updated = setEndpointStatus(
          repository,
          job,
          opId,
          payload.port,
          status,
        );
        if (!updated) return;
        emitter.emit('flow:secrets-updated', { flowId: job, opId });
      } catch (error) {
        emitter.emit(
          'log',
          `Could not mark the endpoint on port ${payload.port} ${status}: ${error}`,
          'error',
        );
      }
    };

  emitter.on('healthcheck:continuous:failure', markEndpoint('OFFLINE'));
  emitter.on('healthcheck:continuous:recovered', markEndpoint('ONLINE'));
}
