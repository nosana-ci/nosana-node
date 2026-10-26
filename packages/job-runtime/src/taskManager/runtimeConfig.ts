/**
 * Settings of the running job runtime rather than of any one task. Set once
 * at boot by whoever starts it (the onchain node, `nosana node run`, or a
 * runtime with no node at all). The defaults read the runtime's own env so it
 * works with nobody to configure it; this is the runtime's equivalent of the
 * node's configs() and knows nothing about the chain.
 */
export type JobRuntimeConfig = {
  /** frps address used to build exposed-port endpoint URLs. */
  frpsServerAddress: string;
  /** The runtime's own version, surfaced to workloads as %%global.version%%. */
  version: string;
  /** Reports a runtime error off the host; unset where there is nowhere to send it. */
  onError?: (report: {
    error_type: string;
    error_name: string;
    error_message: string;
    error_stack: string;
  }) => void;
};

function defaults(): JobRuntimeConfig {
  return {
    frpsServerAddress: process.env.FRP_SERVER_ADDRESS ?? '',
    version: '0.0.0',
  };
}

let current: JobRuntimeConfig = defaults();

/** Sets what is passed; anything omitted keeps its current value. */
export function configureJobRuntime(config: Partial<JobRuntimeConfig>): void {
  current = { ...current, ...config };
}

export function jobRuntimeConfig(): JobRuntimeConfig {
  return current;
}
