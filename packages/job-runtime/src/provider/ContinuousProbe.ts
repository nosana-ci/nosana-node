import type { HealthCheck } from '@nosana/kit';

/** A check that keeps probing after startup: the only kind with probe settings. */
export type ContinuousHealthCheck = Extract<HealthCheck, { continuous: true }>;

/** When a continuous check probes, and when it gives up on the service. */
export type ProbeTiming = {
  intervalMs: number;
  timeoutSeconds: number;
  failureThreshold: number;
};

/** Runs one probe; resolves whether the service answered as the check expects. */
export type RunProbe = (
  check: ContinuousHealthCheck,
  timeoutSeconds: number,
) => Promise<boolean>;

/**
 * Probes one continuous check on its own interval. The service counts as down
 * only once `failureThreshold` probes in a row fail, so a single slow answer or
 * network blip does not take it offline, and as up again on the first probe
 * that passes. `onChange` hears each of those transitions, and nothing else.
 */
export class ContinuousProbe {
  private readonly timing: ProbeTiming;
  private consecutiveFailures = 0;
  private down = false;
  private probeInFlight = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  constructor(
    readonly check: ContinuousHealthCheck,
    defaults: ProbeTiming,
    private readonly runProbe: RunProbe,
    private readonly onChange: (down: boolean) => void,
  ) {
    this.timing = resolveProbeTiming(check, defaults);
  }

  get isDown(): boolean {
    return this.down;
  }

  start(): void {
    this.timer = setInterval(() => void this.probe(), this.timing.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  private async probe(): Promise<void> {
    // A probe allowed longer than the interval would otherwise overlap the next
    // one, and both would count against the same failure streak.
    if (this.probeInFlight) return;
    this.probeInFlight = true;

    const passed = await this.runProbe(
      this.check,
      this.timing.timeoutSeconds,
    ).finally(() => {
      this.probeInFlight = false;
    });

    if (this.stopped) return;
    this.record(passed);
  }

  private record(passed: boolean): void {
    if (passed) {
      this.consecutiveFailures = 0;
      if (!this.down) return;
      this.down = false;
      this.onChange(false);
      return;
    }

    this.consecutiveFailures++;
    if (this.down) return;
    if (this.consecutiveFailures < this.timing.failureThreshold) return;
    this.down = true;
    this.onChange(true);
  }
}

/** The check's own settings, falling back to `defaults` for any it leaves out. */
export function resolveProbeTiming(
  check: ContinuousHealthCheck,
  defaults: ProbeTiming,
): ProbeTiming {
  return {
    intervalMs:
      check.interval_seconds === undefined
        ? defaults.intervalMs
        : check.interval_seconds * 1000,
    timeoutSeconds: check.timeout_seconds ?? defaults.timeoutSeconds,
    failureThreshold: check.failure_threshold ?? defaults.failureThreshold,
  };
}
