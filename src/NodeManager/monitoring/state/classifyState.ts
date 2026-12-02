export enum StateCategory {
  RUNNING_JOB = 'RUNNING_JOB',
  BENCHMARKING = 'BENCHMARKING',
  HEALTHCHECK = 'HEALTHCHECK',
  RESTARTING = 'RESTARTING',
  STARTING = 'STARTING',
  WAITING_FOR_SOL = 'WAITING_FOR_SOL',
  WAITING_FOR_REGISTRATION = 'WAITING_FOR_REGISTRATION',
  DOWNLOADING_RESOURCES = 'DOWNLOADING_RESOURCES',
  JOINING_MARKET = 'JOINING_MARKET',
  QUEUED = 'QUEUED',
  OTHER = 'OTHER',
}

export const stateClassificationMap: { [key: string]: StateCategory } = {
  // RUNNING JOB states
  'job-running': StateCategory.RUNNING_JOB,
  'job-running-success': StateCategory.RUNNING_JOB,
  'job-running-failed': StateCategory.RUNNING_JOB,
  'claiming-job': StateCategory.RUNNING_JOB,
  'claiming-job-success': StateCategory.RUNNING_JOB,
  'claiming-job-failed': StateCategory.RUNNING_JOB,
  'job-starting': StateCategory.RUNNING_JOB,
  'job-starting-success': StateCategory.RUNNING_JOB,
  'job-starting-failed': StateCategory.RUNNING_JOB,
  'awaiting-job-definition': StateCategory.RUNNING_JOB,
  'awaiting-job-definition-success': StateCategory.RUNNING_JOB,
  'awaiting-job-definition-failed': StateCategory.RUNNING_JOB,
  'job-resuming': StateCategory.RUNNING_JOB,
  'job-finishing': StateCategory.RUNNING_JOB,
  'job-finishing-success': StateCategory.RUNNING_JOB,
  'job-finishing-failed': StateCategory.RUNNING_JOB,

  // BENCHMARKING states
  'benchmark-running': StateCategory.BENCHMARKING,
  'benchmark-passed': StateCategory.BENCHMARKING,
  'benchmark-failed': StateCategory.BENCHMARKING,
  'benchmark-error': StateCategory.BENCHMARKING,

  // HEALTHCHECK states
  'health-check-running': StateCategory.HEALTHCHECK,
  'health-check-failed': StateCategory.HEALTHCHECK,

  // RESTARTING states
  'node-restarting': StateCategory.RESTARTING,
  'node-restarted': StateCategory.RESTARTING,

  // STARTING states
  'node-starting': StateCategory.STARTING,
  'node-starting-failed': StateCategory.STARTING,
  'node-started': StateCategory.STARTING,
  'sol-funded': StateCategory.STARTING,
  'registered': StateCategory.STARTING,

  // Waiting for the owner, before the node can do anything
  'waiting-for-sol': StateCategory.WAITING_FOR_SOL,
  'waiting-for-registration': StateCategory.WAITING_FOR_REGISTRATION,
  'registration-failed': StateCategory.WAITING_FOR_REGISTRATION,

  // The market's images and resources, fetched before the node joins it
  'downloading-market-resources': StateCategory.DOWNLOADING_RESOURCES,
  'downloading-market-resources-success': StateCategory.DOWNLOADING_RESOURCES,
  'downloading-market-resources-failed': StateCategory.DOWNLOADING_RESOURCES,

  // JOINING MARKET states
  'queueing-in-market': StateCategory.JOINING_MARKET,
  'queueing-in-market-success': StateCategory.QUEUED,
  'queueing-in-market-failed': StateCategory.QUEUED,
  'queueing-in-market-position': StateCategory.QUEUED,

  // QUEUED states
  'awaiting-job-queue': StateCategory.QUEUED,
  'job-queued': StateCategory.QUEUED,

  // Add other mappings here as needed
};

// Function to classify a state based on its status string
export function classifyState(status: string): StateCategory {
  return stateClassificationMap[status] || StateCategory.OTHER;
}

/**
 * The steps a phase (a benchmark, a health check, a job, the market's resources) is made of: they
 * say what the node does within it, not that it left it.
 */
const STEP = /^(pulling-image|creating-network|deleting-network|running-container|stopping-container|running-operation|stop-operation)(-success|-failed)?$/;

/** The category of the latest status that is not a step, newest last; OTHER without one. */
export function classifyPhase(statuses: string[]): StateCategory {
  for (let i = statuses.length - 1; i >= 0; i--) {
    if (!STEP.test(statuses[i]!)) return classifyState(statuses[i]!);
  }
  return StateCategory.OTHER;
}
