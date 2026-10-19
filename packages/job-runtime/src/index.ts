/**
 * The job runtime: the task manager that runs a job's operations, and the job
 * API served over it. `api/` is the HTTP and WebSocket surface and the ports it
 * reads through, with `api/runtime/` implementing those ports straight from a
 * container runtime socket for the per-job sidecar image (entrypoint
 * `main.ts`); `taskManager/` is the lifecycle of one job's operations.
 */
export type {
  JobRuntimeDeps,
  JobRuntimeGroup,
  JobRuntimeGroupOptions,
  JobRuntimeRequest,
  JobAccountView,
  JobChainResolver,
  AuthValidator,
  FlowReader,
  TaskSource,
  TaskView,
  StreamSource,
  SshAccessPort,
  SshKeyGrantView,
  JobTerminalPort,
  JobTerminalSession,
  ResolveJobId,
  WSBody,
} from './api/types.js';

export { createJobRuntimeHandler } from './api/router.js';
export { createJobRuntimeWsConnectionHandler } from './api/wsHandler.js';

export * from './taskManager/index.js';
