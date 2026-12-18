/**
 * How the node and a job's sidecar meet (`@nosana/job-runtime/host`): the
 * contract of the job's directory and the socket the node serves in it, the
 * sidecar's client for that socket, and the JSON file helpers both use. The
 * sidecar itself is `src/main.ts`.
 */
export * from './contract.js';
export { HostClient, HostRequestError } from './HostClient.js';
export {
  VOLUME_BIND_CAPABILITIES,
  VOLUME_BIND_SECURITY,
  VOLUME_BINDS_ENABLED,
  VOLUME_BINDS_VARIABLE,
} from './volumeBindAccess.js';
export { readJson, writeJsonAtomic } from '../utils/files.js';
export {
  findMountsUnder,
  safeRemoveMountTree,
  tryLazyUnmount,
  type SafeRemoveMountTreeOptions,
  type SafeRemoveMountTreeResult,
} from './safeRemoveMountTree.js';
export {
  StopReasons,
  type StopReason,
} from '../taskManager/stopReasons.js';
