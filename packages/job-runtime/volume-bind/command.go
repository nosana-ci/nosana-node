package main

import (
	"errors"
	"flag"
	"io"
	"path"
	"regexp"
	"strconv"
	"strings"
)

type command interface {
	execute() error
}

// processRef is a container's main process: its PID as the host's PID
// namespace sees it, and the ID of the container it must belong to. The PID
// alone could name another process by the time this program opens it, should
// the container's have exited and the PID been reused.
type processRef struct {
	pid       int
	container string
}

// volumeSource is where the volume is mounted, as the main process of its
// rclone sidecar sees it.
type volumeSource struct {
	sidecar processRef
	path    string
}

type bindCommand struct {
	job      processRef
	target   string
	volume   volumeSource
	readonly bool
	reserved reservedRoots
}

// unbindCommand's volume is nil when the volume's sidecar is gone, which
// leaves only a dead FUSE mount to remove.
type unbindCommand struct {
	job    processRef
	target string
	volume *volumeSource
}

var errUsage = errors.New(
	"usage: volume-bind bind [--readonly] [--reserved <path>]... <job-pid>:<job-container> <target> <volume-pid>:<volume-container> <volume-path> | volume-bind unbind <job-pid>:<job-container> <target> [<volume-pid>:<volume-container> <volume-path>]",
)

func parseCommand(args []string) (command, error) {
	if len(args) == 0 {
		return nil, errUsage
	}
	switch args[0] {
	case "bind":
		return parseBind(args[1:])
	case "unbind":
		return parseUnbind(args[1:])
	}
	return nil, errUsage
}

func parseBind(args []string) (command, error) {
	flags := flag.NewFlagSet("bind", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	readonly := flags.Bool("readonly", false, "")
	var reserved reservedRoots
	flags.Var(&reserved, "reserved", "")
	if err := flags.Parse(args); err != nil {
		return nil, errors.Join(errUsage, err)
	}
	rest := flags.Args()
	if len(rest) != 4 {
		return nil, errUsage
	}
	job, target, err := parseJob(rest[0], rest[1])
	if err != nil {
		return nil, err
	}
	volume, err := parseVolume(rest[2], rest[3])
	if err != nil {
		return nil, err
	}
	return bindCommand{job: job, target: target, volume: volume, readonly: *readonly, reserved: reserved}, nil
}

func parseUnbind(args []string) (command, error) {
	if len(args) != 2 && len(args) != 4 {
		return nil, errUsage
	}
	job, target, err := parseJob(args[0], args[1])
	if err != nil {
		return nil, err
	}
	if len(args) == 2 {
		return unbindCommand{job: job, target: target}, nil
	}
	volume, err := parseVolume(args[2], args[3])
	if err != nil {
		return nil, err
	}
	return unbindCommand{job: job, target: target, volume: &volume}, nil
}

func parseJob(process, target string) (processRef, string, error) {
	job, err := parseProcess(process)
	if err != nil {
		return processRef{}, "", err
	}
	if !isCleanAbsolute(target) {
		return processRef{}, "", errors.New("target must be a clean absolute path")
	}
	return job, target, nil
}

func parseVolume(process, volumePath string) (volumeSource, error) {
	sidecar, err := parseProcess(process)
	if err != nil {
		return volumeSource{}, err
	}
	if !isCleanAbsolute(volumePath) {
		return volumeSource{}, errors.New("volume path must be a clean absolute path")
	}
	return volumeSource{sidecar: sidecar, path: volumePath}, nil
}

// containerID is the full ID Docker and Podman give a container.
var containerID = regexp.MustCompile(`^[0-9a-f]{64}$`)

// parseProcess reads `<pid>:<container-id>`.
func parseProcess(arg string) (processRef, error) {
	pidArg, container, found := strings.Cut(arg, ":")
	pid, err := strconv.Atoi(pidArg)
	if !found || err != nil || pid < 1 {
		return processRef{}, errors.New("a process must be given as <pid>:<container-id>, with a positive pid")
	}
	if !containerID.MatchString(container) {
		return processRef{}, errors.New("a container id must be 64 lowercase hex digits")
	}
	return processRef{pid: pid, container: container}, nil
}

// isCleanAbsolute rejects relative paths and any `.`, `..` or repeated slash,
// so a path means the same thing to the caller as it does here.
func isCleanAbsolute(p string) bool {
	return p != "/" && path.IsAbs(p) && path.Clean(p) == p
}
