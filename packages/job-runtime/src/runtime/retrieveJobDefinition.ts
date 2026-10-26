import type { JobDefinition } from '@nosana/kit';
import { sleep } from '../utils/abort.js';

const JOB_DEFINITION_RETRY_DELAYS_SECONDS = [0.5, 1, 18.5];

/**
 * A job's definition from IPFS, retried through a gateway's brief failures:
 * soon at first, then once more at the 20-second point.
 */
export async function retrieveJobDefinitionWithRetry(
  retrieve: (ipfsHash: string) => Promise<JobDefinition>,
  ipfsHash: string,
  attempts = 0,
): Promise<JobDefinition> {
  try {
    return await retrieve(ipfsHash);
  } catch (error) {
    const retryDelay = JOB_DEFINITION_RETRY_DELAYS_SECONDS[attempts];
    if (retryDelay === undefined) {
      throw error;
    }

    await sleep(retryDelay * 1000);
    return retrieveJobDefinitionWithRetry(retrieve, ipfsHash, attempts + 1);
  }
}
