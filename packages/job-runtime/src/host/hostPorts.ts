import type { AuthHeaderGenerator } from '../logistics/ports.js';
import type { HostClient } from './HostClient.js';

/**
 * Signs as the node, for the logistics: the node signs only the job address,
 * whatever is asked.
 */
export function hostAuthHeaders(
  host: HostClient,
  signal?: AbortSignal,
): AuthHeaderGenerator {
  return {
    async generateHeader() {
      const headers = new Headers();
      headers.append('Authorization', await host.signAuth(signal));
      return headers;
    },
  };
}
