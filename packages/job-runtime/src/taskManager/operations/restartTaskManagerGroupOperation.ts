import TaskManager from '../TaskManager.js';
import { withActiveGroup } from './stayAlive.js';

/**
 * Restarts all operations in the given group sequentially.
 *
 * This method:
 * - Validates the group exists and is active (or reactivates it while parked in `stay_alive`)
 * - Iterates through ops one-by-one, restarting each in order
 * - If any restart fails, it logs and continues to the next op
 */
export async function restartTaskManagerGroupOperations(
  this: TaskManager,
  group: string,
): Promise<void> {
  /**
   * Look up the group and its operation list.
   * If the group doesn't exist in the plan, it's invalid.
   */
  const groupContext = this.executionPlan.find((ctx) => ctx.group === group);
  if (!groupContext) {
    throw new Error('GROUP_NOT_FOUND');
  }

  await withActiveGroup.call(this, group, async () => {
    for (const id of groupContext.ops) {
      try {
        await this.restartTaskManagerOperation(group, id);
      } catch (err) {
        console.warn(`Failed to restart operation ${id}:`, err);
      }
    }
  });
}
