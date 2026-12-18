// Command volume-bind attaches a node-managed volume at a path inside a running
// job container, and detaches it again.
//
// The job runtime runs it with two processes as the host's PID namespace sees
// them (the job runtime shares it): the job container's main process, and the
// main process of the volume's rclone sidecar. The job controls every path in
// its own container, so nothing that decides what is mounted or unmounted is
// read from there:
//
//   - the volume is cloned from the sidecar's mount namespace, which only the
//     node controls, and is made read-only (when asked) and private while it is
//     still detached, before the job can see it;
//   - the target is resolved inside the job's root and held open, so the mount
//     lands on the directory that was checked, whatever the job renames;
//   - unbind removes only a mount of the volume's own filesystem, or a dead FUSE
//     mount, and removes it through that open handle, never by path. The job
//     can make no mount of either kind, so no protective mount of the
//     container runtime (a read-only /proc/sys, a masked /proc file) can ever
//     be taken away.
//
// It is static and runs nothing from the job's filesystem. Its privileges are
// file capabilities (see the README).
//
// Usage:
//
//	volume-bind bind [--readonly] <job-pid>:<job-container> <target> <volume-pid>:<volume-container> <volume-path>
//	volume-bind unbind <job-pid>:<job-container> <target> [<volume-pid>:<volume-container> <volume-path>]
//
// Each process is given with the full ID of its container, and refused unless
// it belongs to it, so a PID reused since the caller read it is never acted on.
// <target> is as the job container sees it; <volume-path> is where the volume is
// mounted as its sidecar sees it. unbind without the volume, whose sidecar is
// gone, removes only a dead FUSE mount. Exit status: 0 done, 1 failed, 2 bad
// usage, 3 the target cannot hold a mount (a file, say), which is the
// requester's to fix. The reason is written to stderr on one line.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
)

const (
	exitDone           = 0
	exitFailed         = 1
	exitUsage          = 2
	exitTargetUnusable = 3
)

func main() {
	os.Exit(run(os.Args[1:], os.Stderr))
}

func run(args []string, stderr io.Writer) int {
	command, err := parseCommand(args)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	// Joining a mount namespace changes the calling thread only, so all of the
	// work has to stay on it.
	runtime.LockOSThread()
	if err := command.execute(); err != nil {
		fmt.Fprintln(stderr, err)
		return exitCodeFor(err)
	}
	return exitDone
}

func exitCodeFor(err error) int {
	var unusable *targetUnusableError
	if errors.As(err, &unusable) {
		return exitTargetUnusable
	}
	return exitFailed
}
