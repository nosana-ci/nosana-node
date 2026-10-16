/**
 * What an orchestrator takes from its host. Everything is optional: the
 * sidecar passes nothing, the node passes its repository and progress bars.
 */

/** Records the containers started through the orchestrator, so the host can
 * reap what a crash orphaned. Keyed by container id. */
export interface ContainerTracker {
  trackContainer(id: string, fields: { name?: string }): void;
  untrackContainer(id: string): void;
}

/** Reports one image pull's layer progress (the node's terminal bars). */
export interface PullProgress {
  start(name: string, options: { format: string }): void;
  update(event: {
    status: string;
    progressDetail?: { current?: number; total?: number };
    id?: string;
  }): void;
  stop(name: string): void;
}

export interface OrchestrationHooks {
  tracker?: ContainerTracker;
  /** Called once per pull; absent means silent pulls. */
  pullProgress?: () => PullProgress;
}
