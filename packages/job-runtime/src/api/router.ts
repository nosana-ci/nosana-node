import express, {
  NextFunction,
  RequestHandler,
  Response,
  Router,
} from 'express';

import { JOB_RUNTIME_PATHS } from './paths.js';
import {
  JobRuntimeDeps,
  JobRuntimeGroup,
  JobRuntimeGroupOptions,
  JobRuntimeRequest,
  ResolveJobId,
} from './types.js';
import { createVerifyJobOwnerSignatureMiddleware } from './middlewares/verifyJobOwnerSignature.js';
import {
  getJobResultsRoute,
  getJobDefinitionRoute,
  postServiceStopRoute,
  getServiceUrlRoute,
} from './routes/definitionAndResults.js';
import { postJobDefinitionRoute } from './routes/postJobDefinition.js';
import {
  getOperationsStatusHandler,
  getOperationStatusHandler,
  getCurrentGroupStatusHandler,
  getGroupStatusHandler,
  restartOperationHandler,
  restartGroupOperationHandler,
  stopOperationHandler,
  stopGroupOperationHandler,
} from './routes/operations.js';
import { getJobStatsRoute, getJobStatsStreamRoute } from './routes/stats.js';
import { getJobInfoRoute } from './routes/info.js';
import {
  postSshAuthorizeRoute,
  getSshKeysRoute,
  deleteSshKeyRoute,
} from './routes/ssh.js';
import {
  getVolumesRoute,
  postVolumeMountRoute,
  deleteVolumeMountRoute,
} from './routes/volumes.js';

/** Route groups still mirrored under the deprecated `/job/:jobId` node API prefix. */
export const NODE_COMPAT_JOB_RUNTIME_GROUPS: JobRuntimeGroup[] = [
  'engine',
  'runtime',
];

export const ALL_JOB_RUNTIME_GROUPS: JobRuntimeGroup[] = [
  'engine',
  'runtime',
  'volumes',
];

/** Routes that need the host's task manager and flow records. */
function registerEngineRoutes(router: Router) {
  router.get(JOB_RUNTIME_PATHS.info, getJobInfoRoute);
  router.get(JOB_RUNTIME_PATHS.results, getJobResultsRoute);
  router.get(JOB_RUNTIME_PATHS.jobDefinition, getJobDefinitionRoute);
  router.get(JOB_RUNTIME_PATHS.ops, getOperationsStatusHandler);
  router.get(JOB_RUNTIME_PATHS.op, getOperationStatusHandler);
  router.get(JOB_RUNTIME_PATHS.currentGroup, getCurrentGroupStatusHandler);
  router.get(JOB_RUNTIME_PATHS.group, getGroupStatusHandler);
  router.get(JOB_RUNTIME_PATHS.endpoints, getServiceUrlRoute);

  router.post(JOB_RUNTIME_PATHS.jobDefinition, postJobDefinitionRoute);
  router.post(JOB_RUNTIME_PATHS.restartOperation, restartOperationHandler);
  router.post(JOB_RUNTIME_PATHS.restartGroup, restartGroupOperationHandler);
  router.post(JOB_RUNTIME_PATHS.stopOperation, stopOperationHandler);
  router.post(JOB_RUNTIME_PATHS.stopGroup, stopGroupOperationHandler);
  router.post(JOB_RUNTIME_PATHS.stop, postServiceStopRoute);
}

/** Routes served from the container runtime alone. */
function registerRuntimeRoutes(router: Router) {
  router.get(JOB_RUNTIME_PATHS.stats, getJobStatsRoute);
  router.get(JOB_RUNTIME_PATHS.statsStream, getJobStatsStreamRoute);
  router.post(JOB_RUNTIME_PATHS.sshAuthorize, postSshAuthorizeRoute);
  router.get(JOB_RUNTIME_PATHS.sshKeys, getSshKeysRoute);
  router.delete(JOB_RUNTIME_PATHS.sshKeys, deleteSshKeyRoute);
}

/** Job-API-only dynamic volume routes (not served under `/job/:jobId`). */
function registerVolumeRoutes(router: Router) {
  router.get(JOB_RUNTIME_PATHS.volumes, getVolumesRoute);
  router.post(JOB_RUNTIME_PATHS.volumes, postVolumeMountRoute);
  router.delete(JOB_RUNTIME_PATHS.volume, deleteVolumeMountRoute);
}

/**
 * The job-facing HTTP surface as a single Express handler, serving the
 * requested route groups (default: both) behind one job-owner signature
 * check. The job is identified by {@link ResolveJobId}; requests that don't
 * resolve to a job fall through to the host app's other routes (`next()`).
 */
export function createJobRuntimeHandler(
  deps: JobRuntimeDeps,
  resolveJobId: ResolveJobId,
  { groups = ALL_JOB_RUNTIME_GROUPS }: JobRuntimeGroupOptions = {},
): RequestHandler {
  const router = Router();

  router.use(express.json());
  router.use(createVerifyJobOwnerSignatureMiddleware(deps));
  // A top-level '/job/:jobId/...' route never matched '/job/<id>//ops', but
  // the mount strips it to '/ops'. Leave such paths to the host (its 404).
  router.use((req, _res, next) => {
    const rest = req.originalUrl.split('?')[0].slice(req.baseUrl.length);
    next(rest.startsWith('//') ? 'router' : undefined);
  });

  if (groups.includes('engine')) registerEngineRoutes(router);
  if (groups.includes('runtime')) registerRuntimeRoutes(router);
  if (groups.includes('volumes')) registerVolumeRoutes(router);

  return function jobRuntimeHandler(
    req: JobRuntimeRequest,
    res: Response,
    next: NextFunction,
  ) {
    const jobId = resolveJobId(req);

    if (!jobId) {
      // Not addressed to a job this host serves — let the host app handle it.
      return next();
    }

    req.jobRuntime = { jobId, deps };
    router(req, res, next);
  } as RequestHandler;
}
