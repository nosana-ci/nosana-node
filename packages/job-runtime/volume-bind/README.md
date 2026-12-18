# volume-bind

A small static Go program, shipped in the job runtime image at
`/usr/local/bin/nosana-volume-bind`, that mounts a live volume at any path
inside a job container that is already running, and removes it again.

## Why it exists

Docker and Podman fix a container's mounts when it starts. A cloud volume in an
operation's job definition is bound into its container then; one mounted or
unmounted while the job runs has to change containers that are already
running, at whatever path the request names (`/home/data`, say).

Each cloud volume has its own rclone sidecar, which mounts the bucket at
`/mnt/rclone/data` in its own container. This program copies that mount into
the job container's mount namespace at the target, or removes it from there.
The result behaves like a volume's `dest` in a job definition: it hides what
the path held, honours `readonly`, and needs nothing from the image. Unbind
also removes a volume the container was created with, as both are the same
filesystem.

## The job's filesystem is hostile

The job owns every path in its container: it can rename directories, even the
parents of its mounts, and plant symlinks anywhere. A privileged program that
decides what to mount or unmount from paths there can be steered into taking
down one of the container runtime's protective mounts (the read-only
`/proc/sys`, the masks over `/proc/kcore` and the like), and with those gone a
root job can write `kernel.core_pattern` and run code as root on the host. So
nothing that decides is read from the job's paths:

- **The volume comes from the sidecar.** The program joins the sidecar's mount
  namespace, which only the node writes, opens the volume's mount there and
  copies it (`open_tree`). The copy is made private and, for a read-only op,
  read-only (`mount_setattr`) while it is still detached, so the job never
  sees it any other way.
- **The target is resolved inside the job's root and held open.** Missing
  directories are created and the target opened with `openat2` and
  `RESOLVE_IN_ROOT | RESOLVE_NO_MAGICLINKS`, as a lookup inside the container
  would, but unable to climb out of its root or follow a `/proc` magic link.
  The root is the container's, that of the mount namespace joined, never its
  main process's, which the job can move with `chroot` (into `/proc`, say,
  where `/fs` would be `/proc/fs`).
  The copy is then attached to that open directory (`move_mount`), so renaming
  the path afterwards changes nothing. A target on a shared mount is refused,
  since a mount there would propagate out of the container.
- **Reserved roots are checked where the target really leads.** The job
  runtime passes the paths no volume may be mounted on, over or under
  (`--reserved`: `/proc`, `/sys` and `/dev`, from
  `VOLUME_TARGET_RESERVED_ROOTS` in `@nosana/types`, which clients check too). Each directory on the way
  is checked at the path the kernel gives for it once open, so a symlink such
  as `/data -> /proc` is refused, before anything is created under it. runc
  refuses `/proc` and `/sys` for a container's own mounts the same way.
- **Unbind removes only what the job cannot make.** The mount at the target is
  removed only when it is of the volume's own filesystem (its device matches
  the sidecar's mount) or a dead FUSE mount (its server gone). The job can make
  neither, so no other mount can be taken away whatever the job puts at the
  path. The unmount goes through the program's own `/proc/self/fd` link to the
  open directory, never through the path, and is lazy because that open
  handle keeps the mount busy.

Mount IDs and device numbers come from `statx` and the kernel's mount table,
which the job cannot forge. All of this needs Linux 5.12 or later
(`mount_setattr`).

## How it runs

The job runtime (`provider/volumeBinds/ContainerVolumeBinds.ts`) runs it as a
child process, with the job container's main process ID and full container ID
from `inspect`:

- the job runtime's container shares the host's PID namespace, so the job
  container's main process and the volume sidecar's are both visible, and the
  program enters each one's mount namespace in turn;
- the program holds `SYS_ADMIN`, `SYS_CHROOT`, `SYS_PTRACE` and `DAC_OVERRIDE`
  as file capabilities (set in the image build). On Docker the job runtime's
  container has them in its bounding set only, so the job runtime's own Node.js
  process, running as an unprivileged user, holds none. Podman instead gives
  capabilities added for a non-root user to all of its processes, so there the
  Node.js process holds them too;
- the container runs without AppArmor or SELinux confinement, whose default
  profiles forbid `mount`, and without `no-new-privileges`, which would void
  the file capabilities. The image has no setuid or setgid binaries, so
  nothing else in it can gain privileges.

Whatever starts the job runtime grants this (`VOLUME_BIND_SECURITY` in
`src/host/volumeBindAccess.ts`) and sets `VOLUME_BINDS=enabled`. A job runtime
started without it refuses to change volumes in running containers; the kernel would refuse to run the
program anyway, as its file capabilities are not all in the bounding set.

The job container's own privileges never change. The job runtime holds the
container runtime's socket, which already makes it root-equivalent on the host,
so these settings add no access it did not have.

It is static and runs nothing from the container's filesystem: a dynamically
linked tool would load the container's libraries into a privileged process.

## Usage

```sh
nosana-volume-bind bind [--readonly] [--reserved <path>]... <job-pid>:<job-container> <target> <volume-pid>:<volume-container> <volume-path>
nosana-volume-bind unbind <job-pid>:<job-container> <target> [<volume-pid>:<volume-container> <volume-path>]
```

`<job-pid>` is the job container's main process and `<volume-pid>` the volume
sidecar's, as the job runtime sees them, each with its container's full ID. A
container can stop between the job runtime reading its PID and the program
opening it, and the PID go to another process; so the program opens each
process first and then refuses it unless its cgroup, which Docker and Podman
name after the container's ID, is that container's. This needs the container
created with cgroups, which the node always asks for. `<target>` is as the job container
sees it, `<volume-path>` as the sidecar sees it. `bind` creates missing target
directories and does nothing when the volume is already mounted there.
`unbind` without the volume, whose sidecar is gone, removes only a dead FUSE
mount.

Exit status: `0` done, `1` failed, `2` bad usage, `3` the target cannot hold a
mount (a file, say), which is the requester's to fix. The reason goes to stderr.

Order matters on the way out: the job runtime unbinds before it stops rclone,
otherwise the target is left on a dead mount (`Transport endpoint is not
connected`). A container restart drops what was bound into it live but keeps
what it was created with, so the job runtime watches op containers start and
binds their live volumes again, and does so once in every running op container
when it starts itself, in case one restarted while it was down
(`watchVolumeRebinds.ts`). A container created after a volume was mounted live
gets only what its job definition gives it.

## Develop

```sh
gofmt -l .
go vet ./...
go vet -tags containertest ./...
go test ./...
```

The unit tests cover argument parsing, mountinfo parsing, error
classification, reserved roots and the rule for what unbind may remove. CI
runs them in `volume-bind test`.

The container tests (`containertest/`, behind the `containertest` build tag)
run a job runtime image's volume-bind against real containers, on Docker and on
Podman inside Docker (`nosana/podman`): binding, read-only, repeating and
unbinding work, and a job that owns every path in its container cannot get
volume-bind to remove its protective mounts (the read-only `/proc/sys`, the
masked `/proc/kcore`, write access to `kernel.core_pattern`), mount into a
reserved root, even from a main process chrooted into one, or reach outside its
root. They need a Docker daemon that can
run privileged containers, and take a minute or two:

```sh
JOB_RUNTIME_IMAGE=<image> go test -tags containertest -v ./containertest
```

CI runs them against the image the pipeline built, in `volume-bind containers`.
