import {
  address,
  createNosanaClient,
  validate,
  validateHeaders,
  type Job,
} from '@nosana/kit';

import type {
  AuthValidator,
  JobAccountView,
  JobChainResolver,
} from './api/types.js';

export type JobRuntimeNetwork = 'mainnet' | 'devnet';

/**
 * How long one onchain lookup of a job serves requests. Every request and
 * socket resolves the job for its owner's key, and a poller would otherwise
 * cost the RPC a call each time. What auth reads (owner, timeout, node) only
 * changes on a timeout extension, which may show up this much later.
 */
const JOB_LOOKUP_TTL_MS = 30_000;

/**
 * A resolver that knows one job: any other address is "not found" without a
 * lookup. The sidecar serves one job, and the owner check runs before auth,
 * so this keeps an unauthenticated client from driving RPC calls (or the
 * lookup cache) with addresses of its choosing.
 */
export function servesOneJob(
  jobAddress: string,
  jobs: JobChainResolver,
): JobChainResolver {
  return {
    get: (address) =>
      address === jobAddress ? jobs.get(address) : Promise.resolve(null),
  };
}

/** A resolver that answers from its last lookup of a job for the TTL. A
 * lookup that fails or finds no job is not kept. */
export function cacheJobLookups(
  jobs: JobChainResolver,
  now: () => number = Date.now,
): JobChainResolver {
  const entries = new Map<
    string,
    { at: number; job: Promise<JobAccountView | null> }
  >();
  return {
    get(jobAddress) {
      const hit = entries.get(jobAddress);
      if (hit && now() - hit.at < JOB_LOOKUP_TTL_MS) return hit.job;
      const job = jobs.get(jobAddress).then(
        (found) => {
          if (!found) entries.delete(jobAddress);
          return found;
        },
        (error) => {
          entries.delete(jobAddress);
          throw error;
        },
      );
      entries.set(jobAddress, { at: now(), job });
      return job;
    },
  };
}

/**
 * Read-only onchain lookups and signature validation: the sidecar never
 * signs, so its client has no wallet (the kit loads none from the
 * environment). `rpcUrl` overrides the network's default RPC, the way the
 * node applies `--rpc`; without it mainnet uses the kit's default public RPC,
 * so whoever starts the sidecar should pass the node's resolved RPC. A job
 * address that is not one fails the lookup without an RPC call.
 */
export function createJobRuntimeChain(
  network: JobRuntimeNetwork,
  rpcUrl?: string,
): {
  chainJobs: JobChainResolver;
  auth: AuthValidator;
  /** The job's full account, uncached: what the runtime resolves it from. A
   * running job carries its run's node and start. */
  getJob: (jobAddress: string) => Promise<Job>;
} {
  // Only the kit's errors reach the job's log (its default on devnet is every
  // debug line).
  const kit = createNosanaClient(network, {
    logLevel: 'error',
    ...(rpcUrl ? { solana: { rpcEndpoint: rpcUrl } } : {}),
  });
  const getJob = async (jobAddress: string) =>
    kit.jobs.get(address(jobAddress));
  return {
    chainJobs: cacheJobLookups({
      get: async (jobAddress) => {
        const job = await getJob(jobAddress);
        return {
          project: job.project,
          timeout: Number(job.timeout),
          node: job.node,
        };
      },
    }),
    auth: { validate, validateHeaders },
    getJob,
  };
}
