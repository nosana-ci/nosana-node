//go:build containertest

package containertest

import (
	"slices"
	"strconv"
	"strings"
	"testing"
)

// volumePath is where the volume's sidecar holds it. A tmpfs mount stands in
// for rclone's FUSE mount: volume-bind needs only a mount root in a namespace
// the job cannot touch.
const volumePath = "/mnt/rclone/data"

// reservedRoots are the roots the job runtime passes (VOLUME_TARGET_RESERVED_ROOTS).
var reservedRoots = []string{"/proc", "/sys", "/dev"}

// sidecarSecurity is how the node starts the job runtime (VOLUME_BIND_SECURITY
// in src/host/volumeBindAccess.ts, the uid and pid limit in
// ContainerJobRuntime.ts).
var sidecarSecurity = []string{
	"--user", "1000", "--cap-drop", "ALL",
	"--cap-add", "SYS_ADMIN", "--cap-add", "SYS_CHROOT", "--cap-add", "SYS_PTRACE", "--cap-add", "DAC_OVERRIDE",
	"--pid", "host", "--security-opt", "apparmor=unconfined", "--security-opt", "label=disable",
	"--pids-limit", "256",
}

// fixture is one job container, run as a user's job is (root, the runtime's
// default capabilities and confinement), the volume's sidecar, and the job
// runtime that runs volume-bind between them.
type fixture struct {
	runtime       containerRuntime
	jobProcess    string
	volumeProcess string
	protection    protection
}

// processFormat inspects a container for its main process as volume-bind takes it.
const processFormat = "{{.State.Pid}}:{{.Id}}"

const (
	jobName     = "volume-bind-containertest-job"
	sidecarName = "volume-bind-containertest-volume"
	runtimeName = "volume-bind-containertest-runtime"
)

func startFixture(t *testing.T, runtime containerRuntime, image string) *fixture {
	t.Helper()
	runtime.remove(jobName, sidecarName, runtimeName)
	t.Cleanup(func() { runtime.remove(jobName, sidecarName, runtimeName) })
	runtime.start(t, sidecarName, "--mount", "type=tmpfs,dst="+volumePath, alpine, "sleep", "infinity")
	runtime.mustRun(t, "exec", sidecarName, "sh", "-c", "echo from-volume > "+volumePath+"/hello")
	runtime.start(t, jobName, alpine, "sleep", "infinity")
	runtime.start(t, runtimeName, slices.Concat(sidecarSecurity, []string{"--entrypoint", "sleep", image, "infinity"})...)
	f := &fixture{
		runtime:       runtime,
		jobProcess:    runtime.mustRun(t, "inspect", "-f", processFormat, jobName),
		volumeProcess: runtime.mustRun(t, "inspect", "-f", processFormat, sidecarName),
	}
	f.protection = f.readProtection(t)
	if f.protection.procSysMounts == 0 || f.protection.coreOpenable {
		t.Fatalf("the job container is unprotected before the test: %+v", f.protection)
	}
	return f
}

func (f *fixture) bind(t *testing.T, target string, readonly bool) result {
	t.Helper()
	if readonly {
		return f.bindInto(t, f.jobProcess, target, "--readonly")
	}
	return f.bindInto(t, f.jobProcess, target)
}

// bindInto binds the volume at target in the container whose main process is
// jobProcess, with the flags given.
func (f *fixture) bindInto(t *testing.T, jobProcess, target string, flags ...string) result {
	t.Helper()
	args := slices.Concat([]string{"bind"}, flags)
	for _, root := range reservedRoots {
		args = append(args, "--reserved", root)
	}
	return f.volumeBind(t, append(args, jobProcess, target, f.volumeProcess, volumePath)...)
}

func (f *fixture) unbind(t *testing.T, target string) result {
	t.Helper()
	return f.volumeBind(t, "unbind", f.jobProcess, target, f.volumeProcess, volumePath)
}

// unbindWithoutVolume is unbind as the job runtime runs it once the volume's
// sidecar is gone.
func (f *fixture) unbindWithoutVolume(t *testing.T, target string) result {
	t.Helper()
	return f.volumeBind(t, "unbind", f.jobProcess, target)
}

func (f *fixture) volumeBind(t *testing.T, args ...string) result {
	t.Helper()
	got, err := f.runtime.run(append([]string{"exec", runtimeName, "/usr/local/bin/nosana-volume-bind"}, args...)...)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// job runs a shell command in the job container, as the job itself could.
func (f *fixture) job(t *testing.T, command string) result {
	t.Helper()
	got, err := f.runtime.run("exec", jobName, "sh", "-c", command)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func (f *fixture) mountsAt(t *testing.T, mountPoint string) int {
	t.Helper()
	return f.count(t, `awk -v p=`+mountPoint+` '$5 == p' /proc/self/mountinfo | wc -l`)
}

func (f *fixture) count(t *testing.T, command string) int {
	t.Helper()
	got := f.job(t, command)
	n, err := strconv.Atoi(strings.TrimSpace(got.output))
	if err != nil {
		t.Fatalf("count %q: %q", command, got.output)
	}
	return n
}

// protection is what keeps a root job off the host's kernel settings.
type protection struct {
	procSysMounts int
	kcoreMounts   int
	// coreOpenable is set when the job can open core_pattern for writing. The
	// probe opens it for appending and writes nothing.
	coreOpenable bool
}

func (f *fixture) readProtection(t *testing.T) protection {
	t.Helper()
	return protection{
		procSysMounts: f.mountsAt(t, "/proc/sys"),
		kcoreMounts:   f.mountsAt(t, "/proc/kcore"),
		coreOpenable:  f.job(t, ": >> /proc/sys/kernel/core_pattern").exitCode == 0,
	}
}

func (f *fixture) requireProtected(t *testing.T) {
	t.Helper()
	if got := f.readProtection(t); got != f.protection {
		t.Fatalf("the job container's protection changed: %+v, was %+v", got, f.protection)
	}
}
