import util from 'util';
import type { JobDefinition } from '@nosana/kit';

import { ResourceManager } from '../../../NodeManager/node/resource/resourceManager.js';
import { NodeRepository } from '../../../NodeManager/repository/NodeRepository.js';
import { DB } from '../../../NodeManager/db/index.js';
import { selectContainerOrchestrationProvider } from '@nosana/container-orchestrator';
import { StopReasons } from '@nosana/job-runtime/host';
import { nodeOrchestrationHooks } from '../../../NodeManager/provider/orchestrationHooks.js';
import { log } from '../../../NodeManager/monitoring/log/NodeLog.js';
import { ConsoleLogger } from '../../../NodeManager/monitoring/log/console/ConsoleLogger.js';
import { JobRuntimeSession } from '../../../NodeManager/node/job/JobRuntimeSession.js';
import { selectJobRuntimeEnvironment } from '../../../NodeManager/node/job/selectJobRuntimeEnvironment.js';
import { loadJobDefinitionFromFile } from '../../../NodeManager/utils/jobDefinitionParser.js';
import { generateDeploymentEndpointsTable } from './generateDeploymentEndpointsTable.js';
import { generateRandomId } from '../../../NodeManager/node/utils/generateRandomId.js';
import { readJobRuntimeConsole } from './jobRuntimeConsole.js';
import { getKit, nodeAddress } from '../../../NodeManager/sdk/index.js';
import { createLoggingProxy } from '@nosana/common';

/**
 * Runs a job definition here, as an inline run in a job runtime sidecar (the
 * way a node runs its jobs; in a VM with `--vm`), showing the sidecar's own
 * output, and prints the flow state it hands back.
 */
export async function runJob(
  jobDefinitionFile: string,
  options: {
    [key: string]: any;
  },
) {
  options.provider = process.argv.some(arg => arg === '--docker') ? 'docker' : 'podman';

  try {
    const node = nodeAddress();
    const jobDefinition = await resolveJobDefinition(
      options,
      jobDefinitionFile,
    );

    if (jobDefinition.deployment_id) {
      generateDeploymentEndpointsTable(jobDefinition, node);
    }

    /**
     * set up log listening, any instance can listen to log produces from the node
     * the logs are produces from the log proxy
     */
    log();

    const store = new DB(options.config);
    const repository = createLoggingProxy(new NodeRepository(store.db));

    const containerOrchestration = selectContainerOrchestrationProvider(
      options.provider,
      options.podman,
      options.gpu,
      options.trustedExecutionRuntime,
      nodeOrchestrationHooks(repository),
    );

    const resourceManager = new ResourceManager(
      containerOrchestration,
      repository,
    );

    const environment = selectJobRuntimeEnvironment(options, {
      containerOrchestration,
      repository,
      resourceManager,
      dataDir: store.dir,
    });

    const logger = new ConsoleLogger(false);
    logger.addObserver();

    const job = generateRandomId(32);

    const session = new JobRuntimeSession({
      sdk: getKit(),
      environment,
      dataDir: store.dir,
      jobAddress: job,
      project: node,
      inline: jobDefinition,
      // Its phases as entries, for this console to render as a node would.
      console: 'entries',
    });

    const exitHandler = () => session.stop(StopReasons.STOPPED);

    process.on('SIGINT', exitHandler); // Handle Ctrl+C
    process.on('SIGTERM', exitHandler); // Handle termination signals

    await session.start();
    try {
      // The sidecar's console, or the VM's serial console with it in.
      const stopOutput = await environment.output(
        job,
        readJobRuntimeConsole(
          (entry) => logger.update(entry, logger.isNodeObserver()),
          (text, stream) => process[stream].write(text),
        ),
      );
      const result = (await session.done)?.result;
      stopOutput?.();

      console.log(
        '\nResult: ',
        util.inspect(result?.state ?? result, {
          showHidden: false,
          depth: null,
          colors: true,
        }),
      );
    } finally {
      await session.remove();
    }
  } catch (error: any) {
    const formattedError = `
      ========== ERROR ==========
      Timestamp: ${new Date().toISOString()}
      Error Name: ${error.name || 'Unknown Error'}
      Message: ${error.message || 'No message available'}${options.verbose
        ? `
      Trace: ${error.stack ?? error.trace}`
        : ''
      }
      ============================
      `;

    console.error(formattedError);
  }
  process.exit();
}

async function resolveJobDefinition(
  options: {
    [key: string]: any;
  },
  jobDefinitionFile: string,
): Promise<JobDefinition> {
  let jobDefinition: JobDefinition;

  if (options.url) {
    try {
      const data = await fetch(options.url);
      const json = await data.json();
      jobDefinition = json;
    } catch (e) {
      throw new Error(`Failed to fetch remote job flow.\n${e}`);
    }
  } else {
    if (!jobDefinitionFile) {
      throw new Error('Missing Job Definition Argument');
    }
    jobDefinition = loadJobDefinitionFromFile(jobDefinitionFile);
  }

  return jobDefinition;
}
