import TaskManager, { TaskManagerOps } from '../TaskManager.js';
import { Operation, OperationType } from '@nosana/kit';

/**
 * Builds a map from operation ID to operation object and rejects duplicate IDs.
 */
export function buildOperationMap(
  operations: TaskManagerOps,
): Map<string, Operation<OperationType>> {
  const map = new Map<string, Operation<OperationType>>();
  const duplicates: string[] = [];

  for (const op of operations) {
    if (map.has(op.id)) {
      duplicates.push(op.id);
    } else {
      map.set(op.id, op);
    }
  }

  if (duplicates.length > 0) {
    throw new Error(`Duplicate operation IDs found: ${duplicates.join(', ')}`);
  }

  return map;
}

/**
 * Creates a map from operation ID to operation object.
 *
 * This is used for fast lookup of operations by ID during validation,
 * dependency resolution, and execution planning.
 *
 * It also ensures that there are no duplicate operation IDs in the job definition.
 */
export function createOperationMap(
  this: TaskManager,
): Map<string, Operation<OperationType>> {
  return buildOperationMap(this.operations as TaskManagerOps);
}
