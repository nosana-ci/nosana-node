/**
 * The task manager on its own, for hosts that run jobs but serve no job API
 * (the node): `@nosana/job-runtime/taskManager` loads none of `api/`.
 */
export {
  default as TaskManager,
  StopReasons,
  OperationProgressStatuses,
} from './TaskManager.js';
export type { StopReason } from './TaskManager.js';
export type { GpuFigures, LogType, TaskLog, TaskStat } from './types.js';
export { TaskManagerRegistry } from './TaskManagerRegistry.js';
export { createInitialFlow } from './helpers/createInitialFlow.js';
export { configureJobRuntime, type JobRuntimeConfig } from './runtimeConfig.js';
export type {
  FlowRepository,
  HealthcheckPayload,
  OrchestrationProvider,
  TaskContext,
} from './ports/index.js';
