/** Why a job's operations were stopped, which decides the job's final status. */
export const StopReasons = {
  COMPLETED: 'completed',
  EXPIRED: 'expired',
  STOPPED: 'stopped',
  QUIT: 'quit',
  UNKNOWN: 'unknown',
  RESTART: 'restart',
  UPDATE: 'update',
} as const;

export type StopReason = (typeof StopReasons)[keyof typeof StopReasons];
