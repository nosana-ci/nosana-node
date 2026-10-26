/**
 * Who is running the task manager, which it cannot derive on its own. The
 * runtime's own settings (frps address, version) live in runtimeConfig, not
 * here, so this stays minimal enough to be absent of a node altogether.
 */
export type TaskContext = {
  /** Runner identity, surfaced to workloads as %%global.host%%. */
  host: string;
};
