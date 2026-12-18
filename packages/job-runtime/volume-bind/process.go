package main

import (
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// process is a container's main process, held through its /proc directory as
// this program finds it before changing mount namespace: a container's own
// /proc, which paths reach afterwards, is for the container's PID namespace
// and has no entry for this program. The handle stops working when the process
// exits, so a reused PID cannot stand in for it once it is open.
type process struct{ dir int }

// openProcess opens the process `ref` names, and refuses it unless it belongs
// to `ref`'s container: between the caller reading the PID and this opening
// it, the container's process may have exited and another taken the PID.
func openProcess(ref processRef) (process, error) {
	dir, err := unix.Open(fmt.Sprintf("/proc/%d", ref.pid), unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return process{}, fmt.Errorf("find process %d: %w", ref.pid, err)
	}
	p := process{dir: dir}
	cgroups, err := p.read("cgroup")
	if err == nil && !belongsToContainer(cgroups, ref.container) {
		err = fmt.Errorf("process %d does not belong to container %s: its PID was reused after the container stopped", ref.pid, ref.container)
	}
	if err != nil {
		p.close()
		return process{}, err
	}
	return p, nil
}

// belongsToContainer reports whether a process's cgroups, as /proc/<pid>/cgroup
// lists them, are those of the container `id`. Docker and Podman name a
// container's cgroup after its full ID, whatever the cgroup driver
// (".../docker-<id>.scope", "/docker/<id>", ".../libpod-<id>.scope").
func belongsToContainer(cgroups, id string) bool {
	// Each line is <hierarchy>:<controllers>:<path>; cgroup v2 leaves the
	// controllers empty.
	for _, line := range strings.Split(cgroups, "\n") {
		if fields := strings.SplitN(line, ":", 3); len(fields) == 3 && strings.Contains(fields[2], id) {
			return true
		}
	}
	return false
}

func (p process) close() { unix.Close(p.dir) }

// enterMountNamespace moves the calling thread into the process's mount
// namespace. Afterwards its root and working directory are that namespace's root.
func (p process) enterMountNamespace() error {
	fd, err := unix.Openat(p.dir, "ns/mnt", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open mount namespace: %w", err)
	}
	defer unix.Close(fd)
	// The kernel refuses to move a thread whose root and working directory
	// are shared with other threads, as every Go thread's are by default.
	if err := unix.Unshare(unix.CLONE_FS); err != nil {
		return fmt.Errorf("unshare filesystem context: %w", err)
	}
	if err := unix.Setns(fd, unix.CLONE_NEWNS); err != nil {
		return fmt.Errorf("join mount namespace: %w", err)
	}
	return nil
}

// readMountInfo returns the mounts of the process's namespace as it reads them
// now (see proc(5), mountinfo).
func (p process) readMountInfo() (string, error) {
	return p.read("mountinfo")
}

// read returns the process's /proc file `name` as it reads now.
func (p process) read(name string) (string, error) {
	fd, err := unix.Openat(p.dir, name, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return "", fmt.Errorf("open the process's %s: %w", name, err)
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	raw, err := io.ReadAll(file)
	if err != nil {
		return "", fmt.Errorf("read the process's %s: %w", name, err)
	}
	return string(raw), nil
}

// openOwnDescriptors opens this program's /proc/self/fd. It is opened before
// joining another mount namespace, whose /proc, if any, has no entry for this
// program. Its links lead to, and name, each open file as the kernel sees it.
func openOwnDescriptors() (int, error) {
	fd, err := unix.Open("/proc/self/fd", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, fmt.Errorf("open own descriptors: %w", err)
	}
	return fd, nil
}

// pathOf returns the path of the open file fd as this program's root sees it,
// through its link in descriptors.
func pathOf(descriptors, fd int) (string, error) {
	buf := make([]byte, unix.PathMax)
	n, err := unix.Readlinkat(descriptors, strconv.Itoa(fd), buf)
	if err != nil {
		return "", fmt.Errorf("find the path of an open directory: %w", err)
	}
	return string(buf[:n]), nil
}
