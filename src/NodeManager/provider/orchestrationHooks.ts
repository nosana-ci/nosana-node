import type { OrchestrationHooks } from '@nosana/container-orchestrator';

import type { NodeRepository } from '../repository/NodeRepository.js';
import { createLoggingProxy } from '../monitoring/proxy/loggingProxy.js';
import { MultiProgressBarReporter } from '../node/utils/multiProgressBarReporter.js';

/**
 * What the node hands the shared orchestrators: the containers it starts are
 * tracked in the node database for the resync to reap, and image pulls draw
 * the terminal progress bars.
 */
export function nodeOrchestrationHooks(
  repository: NodeRepository,
): OrchestrationHooks {
  return {
    tracker: repository,
    pullProgress: () => createLoggingProxy(new MultiProgressBarReporter()),
  };
}
