/**
 * Returns true for OCI runtimes that isolate only the workload container in a
 * separate microVM kernel (`SEV-SNP`): the node cannot change mounts inside a
 * running one. Inside a `--cvm` guest or with `SEV-GUEST`, the job runtime,
 * rclone sidecars and workload containers share one guest kernel.
 */
export function isVmIsolatedContainerRuntime(teeRuntime: string | undefined): boolean {
  return teeRuntime === 'SEV-SNP';
}
