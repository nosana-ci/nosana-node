import { configureJobRuntime, type TaskContext } from '@nosana/job-runtime/taskManager';

import { getSDK } from '../sdk/index.js';
import { pkg } from '../../static/index.js';
import { configs } from '../configs/configs.js';
import { reportError } from '../monitoring/reportError.js';

/**
 * The node's side of the job runtime. The runtime's own settings are applied
 * once at boot; the context says who runs a task manager and is built per job.
 */
export function configureJobRuntimeForNode(): void {
  configureJobRuntime({
    frpsServerAddress: configs().frp.serverAddr,
    version: pkg.version,
    onError: reportError,
  });
}

export function createTaskContext(): TaskContext {
  return { host: getSDK().solana.wallet.publicKey.toString() };
}
