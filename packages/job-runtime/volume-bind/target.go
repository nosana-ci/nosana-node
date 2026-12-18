package main

import (
	"errors"
	"fmt"
	"path"
	"strings"

	"golang.org/x/sys/unix"
)

// targetUnusableError means the target path cannot hold a mount, which only
// the requester can change.
type targetUnusableError struct{ reason string }

func (e *targetUnusableError) Error() string { return e.reason }

// makeTarget opens target in the job's root, creating it and its missing
// parents first as Docker does for a volume's destination. Each directory is
// checked where it really is, symlinks resolved, so no directory is created in
// a reserved root and the target overlaps none. It must run in the job's
// mount namespace (see openJobRoot).
func makeTarget(target string, reserved reservedRoots, descriptors int) (int, error) {
	root, err := openJobRoot(descriptors)
	if err != nil {
		return -1, err
	}
	defer root.close()
	parts := strings.Split(strings.TrimPrefix(target, "/"), "/")
	for i, name := range parts {
		parent := "/" + path.Join(parts[:i]...)
		if err := root.makeDirectory(target, parent, name, reserved); err != nil {
			return -1, describeTargetError(path.Join(parent, name), err)
		}
	}
	fd, err := openInRoot(root.fd, target)
	if err != nil {
		return -1, describeTargetError(target, err)
	}
	if err := root.refuseReserved(fd, target, reserved); err != nil {
		unix.Close(fd)
		return -1, err
	}
	return fd, nil
}

// openTarget opens target in the job's root; found is false when there is no
// directory there. It must run in the job's mount namespace.
func openTarget(target string) (fd int, found bool, err error) {
	root, err := openNamespaceRoot()
	if err != nil {
		return -1, false, err
	}
	defer unix.Close(root)
	fd, err = openInRoot(root, target)
	if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) {
		return -1, false, nil
	}
	if err != nil {
		return -1, false, fmt.Errorf("open %s: %w", target, err)
	}
	return fd, true, nil
}

// jobRoot is the job's root directory, open, with what it takes to tell where
// a directory opened under it really is.
type jobRoot struct {
	fd          int
	descriptors int
}

// openJobRoot opens the root of the mount namespace this program has joined,
// which is the root of the container's filesystem. It is not the root of the
// job's main process, which the job can move with chroot: a target resolved
// from there could be "/fs" to every check and /proc/fs in the container.
// This program's own root is the namespace's, so the paths of files it opens
// read as the container's.
func openJobRoot(descriptors int) (jobRoot, error) {
	fd, err := openNamespaceRoot()
	if err != nil {
		return jobRoot{}, err
	}
	return jobRoot{fd: fd, descriptors: descriptors}, nil
}

// openNamespaceRoot opens this program's root, which joining a mount
// namespace sets to that namespace's root.
func openNamespaceRoot() (int, error) {
	fd, err := unix.Open("/", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, fmt.Errorf("open container root: %w", err)
	}
	return fd, nil
}

func (r jobRoot) close() { unix.Close(r.fd) }

// pathInJob returns where the open directory fd is, as the job sees it.
func (r jobRoot) pathInJob(fd int) (string, error) {
	return pathOf(r.descriptors, fd)
}

// makeDirectory creates name in parent, on the way to target, unless parent
// really is in a reserved root.
func (r jobRoot) makeDirectory(target, parent, name string, reserved reservedRoots) error {
	dir, err := openInRoot(r.fd, parent)
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	resolved, err := r.pathInJob(dir)
	if err != nil {
		return err
	}
	if root, ok := reserved.containing(resolved); ok {
		return &targetUnusableError{reason: fmt.Sprintf("%s leads into %s, where volumes may not be mounted", target, root)}
	}
	err = unix.Mkdirat(dir, name, 0o755)
	if errors.Is(err, unix.EEXIST) {
		return nil
	}
	return err
}

func (r jobRoot) refuseReserved(fd int, target string, reserved reservedRoots) error {
	resolved, err := r.pathInJob(fd)
	if err != nil {
		return err
	}
	if resolved == "/" {
		return &targetUnusableError{reason: fmt.Sprintf("%s is the container's root", target)}
	}
	if root, ok := reserved.overlapping(resolved); ok {
		return &targetUnusableError{reason: fmt.Sprintf("%s leads to %s, which overlaps %s, where volumes may not be mounted", target, resolved, root)}
	}
	return nil
}

// openInRoot resolves an absolute path the way the job's own lookup would,
// symlinks included, except that nothing can climb out of the job's root
// (RESOLVE_IN_ROOT) or jump through a /proc magic link to another process's
// files (RESOLVE_NO_MAGICLINKS).
func openInRoot(root int, absolute string) (int, error) {
	relative := strings.TrimPrefix(absolute, "/")
	if relative == "" {
		relative = "."
	}
	how := unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_IN_ROOT | unix.RESOLVE_NO_MAGICLINKS,
	}
	return unix.Openat2(root, relative, &how)
}

// unusableTargetErrors are the failures that come from what the job has at
// the target's path, not from the node.
var unusableTargetErrors = []error{unix.ENOTDIR, unix.ENOENT, unix.ELOOP, unix.EROFS, unix.ENAMETOOLONG}

func describeTargetError(dir string, err error) error {
	var unusable *targetUnusableError
	if errors.As(err, &unusable) {
		return err
	}
	for _, errno := range unusableTargetErrors {
		if errors.Is(err, errno) {
			return &targetUnusableError{reason: fmt.Sprintf("%s cannot be a mount directory: %v", dir, err)}
		}
	}
	return fmt.Errorf("create %s: %w", dir, err)
}
