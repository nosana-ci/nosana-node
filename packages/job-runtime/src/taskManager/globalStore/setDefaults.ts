import {
  JobDefinition,
  Operation,
  isOperator,
  isSpreadMarker,
  ExposedPort,
} from '@nosana/kit';

import TaskManager from '../TaskManager.js';
import { jobRuntimeConfig } from '../runtimeConfig.js';
import { deploymentExposeId, generateExposeId } from '@nosana/common';

export function setDefaults(
  this: TaskManager,
  flowId: string,
  project: string,
  jobDefinition: JobDefinition,
): void {
  if (jobDefinition.global?.variables) {
    this.globalOpStore.variables = {
      ...this.globalOpStore.variables,
      ...jobDefinition.global.variables,
    };
    this.globalStore.variables = {
      ...this.globalStore.variables,
      ...jobDefinition.global.variables,
    };
  }

  processOperationsForEndpoints.call(
    this,
    flowId,
    project,
    jobDefinition,
    jobDefinition.ops,
  );
}

export function rehydrateEndpointsForOperation(
  this: TaskManager,
  flowId: string,
  project: string,
  jobDefinition: JobDefinition,
  opId: string,
): void {
  const op = jobDefinition.ops.find((o) => o.id === opId);
  if (!op) return;

  processOperationsForEndpoints.call(this, flowId, project, jobDefinition, [
    op,
  ]);
}

function processOperationsForEndpoints(
  this: TaskManager,
  flowId: string,
  project: string,
  jobDefinition: JobDefinition,
  ops: JobDefinition['ops'],
): void {
  const { frpsServerAddress } = jobRuntimeConfig();
  const deploymentFlowId =
    jobDefinition.deployment_id &&
    deploymentExposeId(jobDefinition.deployment_id, project);

  for (const op of ops) {
    const index = jobDefinition.ops.findIndex((o) => o.id === op.id);
    if (op.type === 'container/run') {
      const { args } = op as Operation<'container/run'>;
      if (args.expose) {
        const opStore = (this.globalOpStore[op.id] ??= {});

        if (!opStore.endpoint) {
          opStore.endpoint = {} as Record<string, string>;
        }

        if (Array.isArray(args.expose)) {
          for (const exposedPort of args.expose) {
            if (isSpreadMarker(exposedPort)) continue; // skip dynamic
            if (typeof exposedPort === 'string' && isOperator(exposedPort))
              continue;

            const p =
              typeof exposedPort === 'object'
                ? (exposedPort as ExposedPort).port
                : exposedPort;
            (opStore.endpoint as Record<string, string>)[
              `${p}`
            ] = `${generateExposeId(flowId, index, p, args.private)}.${frpsServerAddress}`;
          }
        } else {
          if (
            !isSpreadMarker(args.expose) &&
            !(typeof args.expose === 'string' && isOperator(args.expose))
          ) {
            opStore.endpoint[`${args.expose}`] = `${generateExposeId(
              flowId,
              index,
              args.expose as string | number,
              args.private,
            )}.${frpsServerAddress}`;
          }
        }

        if (deploymentFlowId) {
          opStore.deployment_endpoint = `${generateExposeId(
            deploymentFlowId,
            op.id,
            0,
            false,
          )}.${frpsServerAddress}`;
        }
      }
    }
  }
}
