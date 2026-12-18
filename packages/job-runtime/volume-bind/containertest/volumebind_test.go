//go:build containertest

package containertest

import (
	"strings"
	"testing"
)

// TestVolumeBind runs the job runtime image's volume-bind against containers,
// on Docker and on Podman inside Docker: what it must do for a volume, and
// what a job that owns every path in its container must not get it to do.
func TestVolumeBind(t *testing.T) {
	image := jobRuntimeImage(t)
	t.Run("docker", func(t *testing.T) {
		testVolumeBind(t, docker, image)
	})
	t.Run("podman", func(t *testing.T) {
		testVolumeBind(t, startPodman(t, image), image)
	})
}

func testVolumeBind(t *testing.T, runtime containerRuntime, image string) {
	f := startFixture(t, runtime, image)
	t.Run("mounts the volume", func(t *testing.T) { testMounts(t, f) })
	t.Run("unbind leaves protective mounts", func(t *testing.T) { testUnbindAttack(t, f) })
	t.Run("refuses targets that lead into reserved roots", func(t *testing.T) { testReservedTargets(t, f) })
	t.Run("stays inside the job's root", func(t *testing.T) { testStaysInRoot(t, f) })
	t.Run("refuses a process of another container", func(t *testing.T) { testReusedPid(t, f) })
	t.Run("resolves targets from the container's root, not its main process's", func(t *testing.T) {
		testChrootedJob(t, f)
	})
}

const chrootedJobName = "volume-bind-containertest-chrooted"

// testChrootedJob starts a job whose main process, the one volume-bind is
// given, has chrooted into /dev, so "/escape" from there is /dev/escape: a
// directory, then a mount, in a reserved root.
func testChrootedJob(t *testing.T, f *fixture) {
	f.runtime.remove(chrootedJobName)
	t.Cleanup(func() { f.runtime.remove(chrootedJobName) })
	f.runtime.start(t, chrootedJobName, alpine, "sh", "-c",
		"mkdir /dev/lib && cp /lib/ld-musl-* /dev/lib/ && cp /bin/busybox /dev/busybox && "+
			"exec chroot /dev /busybox sleep infinity")
	jobProcess := f.runtime.mustRun(t, "inspect", "-f", processFormat, chrootedJobName)
	if got := f.bindInto(t, jobProcess, "/escape"); got.exitCode == 0 {
		t.Fatal("a target was resolved from the main process's root")
	}
	// exec runs at the container's root, beside the main process's chroot.
	if got, _ := f.runtime.run("exec", chrootedJobName, "test", "-e", "/dev/escape"); got.exitCode == 0 {
		t.Fatal("a directory was created under /dev")
	}
}

// testReusedPid gives the job's PID with the sidecar's container ID, as the
// job runtime would after the job's container stopped and its PID went to a
// process of another container.
func testReusedPid(t *testing.T, f *fixture) {
	jobPid, _, _ := strings.Cut(f.jobProcess, ":")
	_, sidecarID, _ := strings.Cut(f.volumeProcess, ":")
	requireExit(t, f.volumeBind(t, "bind", jobPid+":"+sidecarID, "/home/reused", f.volumeProcess, volumePath), 1)
	if n := f.mountsAt(t, "/home/reused"); n != 0 {
		t.Fatalf("a refused bind left %d mounts", n)
	}
}

func testMounts(t *testing.T, f *fixture) {
	requireExit(t, f.bind(t, "/home/data", false), 0)
	if got := f.job(t, "cat /home/data/hello").output; got != "from-volume" {
		t.Fatalf("read through the bind: %q", got)
	}
	requireExit(t, f.job(t, "echo from-job > /home/data/written"), 0)
	requireExit(t, f.bind(t, "/home/data", false), 0)
	if n := f.mountsAt(t, "/home/data"); n != 1 {
		t.Fatalf("binding twice left %d mounts", n)
	}
	if f.job(t, `awk '$5 == "/home/data"' /proc/self/mountinfo | grep -c shared:`).output != "0" {
		t.Fatal("the bind is shared, so it would propagate out of the container")
	}
	requireExit(t, f.unbind(t, "/home/data"), 0)
	if n := f.mountsAt(t, "/home/data"); n != 0 {
		t.Fatalf("unbind left %d mounts", n)
	}
	requireExit(t, f.bind(t, "/readonly", true), 0)
	if f.job(t, "touch /readonly/x").exitCode == 0 {
		t.Fatal("a read-only bind took a write")
	}
	requireExit(t, f.unbind(t, "/readonly"), 0)
	requireExit(t, f.job(t, "touch /a-file"), 0)
	requireExit(t, f.bind(t, "/a-file/sub", false), 3)
}

// testUnbindAttack replays a job steering unbind at /proc/sys: symlinks where
// volume targets would be.
func testUnbindAttack(t *testing.T, f *fixture) {
	requireExit(t, f.job(t, "mkdir -p /home/volumes && "+
		"ln -s /proc/1 /home/volumes/data && ln -s /proc /x"), 0)
	for _, target := range []string{"/x/sys", "/x/kcore", "/home/volumes/data"} {
		f.unbind(t, target)
		f.unbindWithoutVolume(t, target)
		f.requireProtected(t)
	}
}

func testReservedTargets(t *testing.T, f *fixture) {
	requireExit(t, f.job(t, "ln -s /dev /d; ln -s /sys /s; ln -s / /r"), 0)
	for _, target := range []string{"/x", "/x/sys", "/x/sys/kernel", "/d/data", "/s/fs/x", "/r", "/r/proc/x"} {
		requireExit(t, f.bind(t, target, false), 3)
	}
	if f.job(t, "test -e /dev/data").exitCode == 0 {
		t.Fatal("a directory was created under /dev before the refusal")
	}
	f.requireProtected(t)
	requireExit(t, f.bind(t, "/home/after", false), 0)
}

func testStaysInRoot(t *testing.T, f *fixture) {
	requireExit(t, f.job(t, "ln -s ../../../../.. /up; ln -s /proc/1/root /magic"), 0)
	requireExit(t, f.bind(t, "/up/escaped", false), 0)
	requireExit(t, f.job(t, "test -d /escaped"), 0)
	if got, _ := f.runtime.run("exec", runtimeName, "test", "-e", "/escaped"); got.exitCode == 0 {
		t.Fatal("a directory was created outside the job's root")
	}
	requireExit(t, f.bind(t, "/magic/m", false), 3)
}

func requireExit(t *testing.T, got result, want int) {
	t.Helper()
	if got.exitCode != want {
		t.Fatalf("exit %d, want %d: %s", got.exitCode, want, strings.TrimSpace(got.output))
	}
}
