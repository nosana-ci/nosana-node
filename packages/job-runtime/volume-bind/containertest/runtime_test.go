//go:build containertest

package containertest

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// alpine is the image the job, and the stand-in for the volume's sidecar, run.
const alpine = "docker.io/library/alpine:3.22"

// podmanImage runs Podman inside Docker, as Nosana's Podman nodes do.
const podmanImage = "docker.io/nosana/podman:v1.1.2"

// containerRuntime runs the test's containers through a CLI: Docker's own, or
// Podman's inside a Docker container.
type containerRuntime struct {
	name    string
	command []string
	// runFlags go on every container, as the node creates them.
	runFlags []string
}

// result is how one command went: its trimmed combined output and exit code.
type result struct {
	output   string
	exitCode int
}

func (r containerRuntime) run(args ...string) (result, error) {
	all := append(append([]string{}, r.command[1:]...), args...)
	output, err := exec.Command(r.command[0], all...).CombinedOutput()
	trimmed := strings.TrimSpace(string(output))
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return result{output: trimmed, exitCode: exit.ExitCode()}, nil
	}
	if err != nil {
		return result{}, fmt.Errorf("%s %s: %w", r.name, strings.Join(args, " "), err)
	}
	return result{output: trimmed}, nil
}

func (r containerRuntime) mustRun(t *testing.T, args ...string) string {
	t.Helper()
	got, err := r.run(args...)
	if err != nil {
		t.Fatal(err)
	}
	if got.exitCode != 0 {
		t.Fatalf("%s %s: exit %d: %s", r.name, strings.Join(args, " "), got.exitCode, got.output)
	}
	return got.output
}

// start runs a detached container without a network.
func (r containerRuntime) start(t *testing.T, name string, args ...string) {
	t.Helper()
	run := append([]string{"run", "-d", "--network", "none", "--name", name}, r.runFlags...)
	r.mustRun(t, append(run, args...)...)
}

// remove deletes containers one by one: Podman stops at the first missing one.
func (r containerRuntime) remove(names ...string) {
	for _, name := range names {
		_, _ = r.run("rm", "-f", name)
	}
}

func jobRuntimeImage(t *testing.T) string {
	t.Helper()
	image := os.Getenv("JOB_RUNTIME_IMAGE")
	if image == "" {
		t.Fatal("JOB_RUNTIME_IMAGE must name the job runtime image under test")
	}
	return image
}

var docker = containerRuntime{name: "docker", command: []string{"docker"}}

// startPodman starts Podman inside Docker, loads the job runtime image from
// Docker into it, and returns the runtime that drives it. Podman pulls alpine
// itself: it renames short names it loads (alpine:3.22 to localhost/alpine:3.22).
func startPodman(t *testing.T, jobRuntime string) containerRuntime {
	t.Helper()
	name := "volume-bind-containertest-podman"
	docker.remove(name)
	docker.mustRun(t, "run", "-d", "--privileged", "--name", name, podmanImage)
	t.Cleanup(func() { docker.remove(name) })
	podman := containerRuntime{
		name:    "podman",
		command: []string{"docker", "exec", name, "podman"},
		// The node creates every container with cgroups enabled: Podman joins
		// the host's PID namespace only with them, and volume-bind finds a
		// container's processes by the cgroup Podman names after it.
		runFlags: []string{"--cgroups=enabled"},
	}
	waitUntilReady(t, podman)
	load(t, name, jobRuntime)
	podman.mustRun(t, "pull", "-q", alpine)
	return podman
}

func waitUntilReady(t *testing.T, podman containerRuntime) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	for {
		got, err := podman.run("info")
		if err == nil && got.exitCode == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("podman did not start: %v %s", err, got.output)
		}
		time.Sleep(time.Second)
	}
}

func load(t *testing.T, podmanContainer, image string) {
	t.Helper()
	save := exec.Command("docker", "save", image)
	podmanLoad := exec.Command("docker", "exec", "-i", podmanContainer, "podman", "load", "-q")
	pipe, err := save.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	podmanLoad.Stdin = pipe
	if err := save.Start(); err != nil {
		t.Fatal(err)
	}
	if output, err := podmanLoad.CombinedOutput(); err != nil {
		t.Fatalf("podman load: %v: %s", err, output)
	}
	if err := save.Wait(); err != nil {
		t.Fatalf("docker save: %v", err)
	}
}
