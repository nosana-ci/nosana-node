import type { EventEmitter } from 'events';
import { SendJobDefinationLogicstics, JobDefinition } from '@nosana/sdk';

import type { AuthHeaderGenerator } from './ports.js';
import { ApiListenJobDefinitionStrategy } from './definition/ApiListenJobDefinitionStrategy.js';
import { ApiJobDefinitionStrategy } from './definition/ApiJobDefinitionStrategy.js';

export interface JobDefinitionStrategy {
  load(
    jobId: string,
    args: SendJobDefinationLogicstics['args'],
  ): Promise<JobDefinition>;
}

export class JobDefinitionStrategySelector {
  /**
   * @param events - Where the job API relays a posted definition ('job-definition').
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
  selectStrategy(name: string): JobDefinitionStrategy {
    switch (name) {
      case 'api-listen':
        return new ApiListenJobDefinitionStrategy(this.events);
      case 'api':
        return new ApiJobDefinitionStrategy(this.auth);
      default:
        throw new Error(`Unsupported strategy: ${name}`);
    }
  }
}
