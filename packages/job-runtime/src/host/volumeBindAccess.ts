import type { RunContainerArgs } from '@nosana/container-orchestrator';

/**
 * What the sidecar runs volume-bind with to mount live volumes at any path
 * inside a job container (see volume-bind/README.md): SYS_ADMIN to mount,
 * SYS_CHROOT to join a mount namespace, SYS_PTRACE to open the namespace of a
 * container running as another user, and DAC_OVERRIDE to create a target
 * directory that user owns. The image's `setcap` (packages/job-runtime/Dockerfile)
 * and the VM guest's launcher (images/golden-vm/files/nosana-job-runtime) name
 * the same four.
 */
export const VOLUME_BIND_CAPABILITIES = ['SYS_ADMIN', 'SYS_CHROOT', 'SYS_PTRACE', 'DAC_OVERRIDE'];

/**
 * What the sidecar's container is started with, on top of its other security
 * settings, for volume-bind to work: the capabilities (volume-bind takes them
 * from its file capabilities, which is why the container cannot have
 * no-new-privileges; on Docker the sidecar's own unprivileged process holds
 * none, while Podman gives a non-root user's processes the capabilities added),
 * the host's PID namespace to reach job containers' processes, and no
 * AppArmor or SELinux confinement, whose default profiles forbid mounting.
 */
export const VOLUME_BIND_SECURITY = {
  capAdd: VOLUME_BIND_CAPABILITIES,
  hostPid: true,
  unconfined: true,
} satisfies RunContainerArgs['security'];

/**
 * Set to {@link VOLUME_BINDS_ENABLED} by whatever starts the sidecar with
 * {@link VOLUME_BIND_SECURITY}. Unset, the sidecar refuses to mount volumes
 * into running containers: it was started without what volume-bind needs.
 */
export const VOLUME_BINDS_VARIABLE = 'VOLUME_BINDS';
export const VOLUME_BINDS_ENABLED = 'enabled';
