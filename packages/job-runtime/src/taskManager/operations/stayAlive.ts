import type TaskManager from '../TaskManager.js';

const stayAliveWakeups = new WeakMap<TaskManager, () => void>();

/**
 * Keeps a `stay_alive` job alive after its execution plan finishes until the
 * job is aborted (via update, stop, expiry, or shutdown). While parked, an
 * operation or group restart can reactivate a group via
 * {@link beginParkedGroupActivation}; its operations drain here before the
 * manager parks again.
 */
export async function waitForStayAlive(this: TaskManager): Promise<void> {
  if (!this.definition.stay_alive) return;

  const signal = this.mainAbortController.signal;

  while (!signal.aborted) {
    if (!this.currentGroup) {
      await waitUntilAbortedOrWoken.call(this, signal);
    }

    if (!this.currentGroup) break;

    await drainActiveGroup.call(this);
  }
}

/** Whether the task manager is parked in `stay_alive` and can reactivate a group. */
export function canActivateParkedGroup(this: TaskManager): boolean {
  return (
    stayAliveWakeups.has(this) && !this.mainAbortController.signal.aborted
  );
}

/**
 * Transitions a parked `stay_alive` task manager into `group` so an operation
 * or group restart can register its work before waking {@link waitForStayAlive}.
 * Caller must invoke the returned wake callback once work is queued.
 */
export function beginParkedGroupActivation(
  this: TaskManager,
  group: string,
): () => void {
  const wake = stayAliveWakeups.get(this);
  if (!wake || this.mainAbortController.signal.aborted) {
    throw new Error('GROUP_NOT_ACTIVE');
  }

  stayAliveWakeups.delete(this);
  this.currentGroup = group;
  this.events.emit('flow:updated', {
    jobId: this.job,
    type: 'group:start',
    group,
  });

  return wake;
}

function waitUntilAbortedOrWoken(
  this: TaskManager,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const wake = () => {
      if (stayAliveWakeups.get(this) === wake) {
        stayAliveWakeups.delete(this);
      }
      signal.removeEventListener('abort', wake);
      resolve();
    };

    stayAliveWakeups.set(this, wake);
    signal.addEventListener('abort', wake, { once: true });
  });
}

async function drainActiveGroup(this: TaskManager): Promise<void> {
  try {
    while (this.currentGroupOperationsPromises.size > 0) {
      await Promise.all([...this.currentGroupOperationsPromises.values()]);
    }
  } finally {
    const finishedGroup = this.currentGroup;
    this.currentGroup = undefined;
    this.currentGroupOperationsPromises.clear();
    this.events.emit('flow:updated', {
      jobId: this.job,
      type: 'group:end',
      group: finishedGroup,
    });
  }
}
