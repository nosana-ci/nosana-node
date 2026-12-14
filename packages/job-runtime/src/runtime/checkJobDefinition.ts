import {
  validateJobDefinition,
  type JobDefinition,
  type OperationArgsMap,
} from '@nosana/kit';

import { isDeclaredS3Volume } from '../provider/rclone/rcloneVolumeSpec.js';
import { buildOperationMap } from '../taskManager/executions/createOperationMap.js';
import { assertValidExecutionPlan } from '../taskManager/executions/validateExecutionPlan.js';

export type DefinitionValidationResult =
  | { ok: true; definition: JobDefinition }
  | { ok: false; error: unknown };

/**
 * Validates a job definition against the kit schema, the node's TEE capability,
 * and the task manager's execution-plan dependency rules. Used both at job
 * start and before accepting a mid-job definition update.
 */
export function checkJobDefinition(
  input: unknown,
  options: { teeRuntime?: string } = {},
): DefinitionValidationResult {
  const validation = validateJobDefinition(input);
  if (!validation.success) {
    return { ok: false, error: validation.errors };
  }

  const definition = input as JobDefinition;
  const s3CreateConflict = definition.ops.find(
    (op) =>
      op.type === 'container/create-volume' &&
      isDeclaredS3Volume(
        definition,
        (op.args as OperationArgsMap['container/create-volume']).name,
      ),
  );
  if (s3CreateConflict) {
    const name = (s3CreateConflict.args as OperationArgsMap['container/create-volume']).name;
    return {
      ok: false,
      error: `container/create-volume cannot target S3 volume "${name}"`,
    };
  }
  const wantsTee = definition.ops.some(
    (op) =>
      op.type === 'container/run' &&
      (op.args as OperationArgsMap['container/run']).trusted_execution_env,
  );
  if (wantsTee && !options.teeRuntime) {
    return {
      ok: false,
      error: 'Node does not support Trusted Execution Environments',
    };
  }

  try {
    const opMap = buildOperationMap(definition.ops);
    assertValidExecutionPlan(definition.ops, opMap);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return { ok: true, definition };
}
