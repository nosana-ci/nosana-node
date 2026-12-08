import type { Operation, OperationType } from '@nosana/kit';
import TaskManager, { TaskManagerOps } from '../TaskManager.js';

/**
 * Validates the structure and dependencies in an execution plan:
 * no self-dependencies, no undefined dependencies, and no cross-group dependencies.
 */
export function assertValidExecutionPlan(
  operations: TaskManagerOps,
  opMap: Map<string, Operation<OperationType>>,
): void {
  const errors: string[] = [];

  for (const op of operations) {
    const opId = op.id;
    const dependsOn = op.execution?.depends_on ?? [];

    if (dependsOn.includes(opId)) {
      errors.push(
        `Invalid dependency: Operation '${opId}' cannot depend on itself.`,
      );
    }

    for (const depId of dependsOn) {
      const depOp = opMap.get(depId);

      if (!depOp) {
        errors.push(
          `Invalid dependency: Operation '${opId}' depends on non existent op '${depId}'.`,
        );
        continue;
      }

      const opGroup = op.execution?.group;
      const depGroup = depOp.execution?.group;

      if (opGroup !== depGroup) {
        errors.push(
          `Invalid dependency: '${opId}' in group '${opGroup}' depends on '${depId}' in group '${depGroup}'`,
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      'Execution Plan Validation Failed:\n' +
        errors.map((e) => `- ${e}`).join('\n'),
    );
  }
}

/**
 * Validates the structure and dependencies in the execution plan.
 *
 * Checks for:
 * - Self-dependencies
 * - Dependencies on undefined operations
 * - Cross-group dependencies (which are currently disallowed)
 *
 * If any validation errors are found, the function throws with a detailed message.
 */
export function validateExecutionPlan(this: TaskManager): void {
  assertValidExecutionPlan(this.operations as TaskManagerOps, this.opMap);
}
