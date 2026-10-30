import { describe, expect, it } from 'vitest';

import { isPidAlive } from '../processes.js';

/** A pid no real process has (beyond pid_max), so liveness probes say dead. */
const DEAD_PID = 999999999;

describe('isPidAlive', () => {
  it('sees the current process as alive and a beyond-pid_max pid as dead', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(DEAD_PID)).toBe(false);
  });
});
