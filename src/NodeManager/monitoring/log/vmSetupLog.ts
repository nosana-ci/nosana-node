import { logEmitter } from '@nosana/common';

/** The log stream's class for a job VM's setup. */
export const VM_SETUP_LOG_CLASS = 'VmJobRuntime';
/**
 * The setup itself: `call` as it starts, `return` once the VM is up, `error`, carrying what was
 * thrown, if it fails.
 */
export const VM_SETUP_LOG_METHOD = 'setup';
/** How NodeLog names the setup to its observers (see ConsoleLogger). */
export const VM_SETUP_NODE_LOG_METHOD = `${VM_SETUP_LOG_CLASS}.${VM_SETUP_LOG_METHOD}`;

/**
 * Runs a job VM's setup bracketed on the node's log stream, which the console shows as one
 * spinner. Answers or throws as `setup` does.
 */
export async function trackVmSetup<T>(jobAddress: string, setup: () => Promise<T>): Promise<T> {
  emit('call', jobAddress);
  let result: T;
  try {
    result = await setup();
  } catch (error) {
    emit('error', jobAddress, error);
    throw error;
  }
  emit('return', jobAddress);
  return result;
}

function emit(type: 'call' | 'return' | 'error', jobAddress: string, error?: unknown): void {
  logEmitter.emit('log', {
    class: VM_SETUP_LOG_CLASS,
    method: VM_SETUP_LOG_METHOD,
    arguments: [jobAddress],
    timestamp: new Date().toISOString(),
    type,
    ...(type === 'error' && { error }),
  });
}
