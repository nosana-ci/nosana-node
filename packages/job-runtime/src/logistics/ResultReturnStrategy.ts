import type { EventEmitter } from 'events';
import { FlowState, ReceiveJobResultLogicstics } from '@nosana/sdk';

import type { AuthHeaderGenerator } from './ports.js';
import { ApiResultReturnStrategy } from './result/ApiResultReturnStrategy.js';
import { ApiListenResultReturnStrategy } from './result/ApiListenResultReturnStrategy.js';

export interface ResultReturnStrategy {
  load(
    jobId: string,
    args: ReceiveJobResultLogicstics['args'],
    results: FlowState,
    orginalState: string,
  ): Promise<boolean>;
}

export class ResultReturnStrategySelector {
  /**
   * @param events - Where the job API relays a collected result ('job-result').
   * @param auth - Signs 'api' requests as the node.
   */
  constructor(
    private readonly events: EventEmitter,
    private readonly auth: AuthHeaderGenerator,
  ) {}

  /**
   * Selects the appropriate JobDefinitionStrategy based on the name.
   * @param name - The name/type of the strategy ('api-listen' or 'api').
   * @returns JobDefinitionStrategy
   */
  selectStrategy(name: string): ResultReturnStrategy {
    switch (name) {
      case 'api-listen':
        return new ApiListenResultReturnStrategy(this.events);
      case 'api':
        return new ApiResultReturnStrategy(this.auth);
      default:
        throw new Error(`Unsupported strategy: ${name}`);
    }
  }
}
