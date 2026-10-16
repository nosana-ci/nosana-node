import { DB } from '../../../NodeManager/db/index.js';
import { ResourceManager } from '../../../NodeManager/node/resource/resourceManager.js';
import { selectContainerOrchestrationProvider } from '@nosana/container-orchestrator';
import { nodeOrchestrationHooks } from '../../../NodeManager/provider/orchestrationHooks.js';
import { NodeRepository } from '../../../NodeManager/repository/NodeRepository.js';

export * from './action.js';

export async function pruneResources(options: { [key: string]: any }) {
  options.provider = process.argv.some(arg => arg === '--docker') ? 'docker' : 'podman';

  try {
    const db = new DB(options.config).db;
    const repository = new NodeRepository(db);

    const containerOrchestration = selectContainerOrchestrationProvider(
      options.provider,
      options.podman,
      options.gpu,
      undefined,
      nodeOrchestrationHooks(repository),
    );

    const resourceManager = new ResourceManager(
      containerOrchestration,
      repository,
    );
    await resourceManager.prune();

    console.log('Finished pruning system');
  } catch (error) {
    throw new Error(`Pruning system failed: ${error}`);
  }
}
