package main

import (
	"errors"
	"fmt"

	"golang.org/x/sys/unix"
)

// detachedVolume is a private copy of the volume's mount, attached nowhere yet.
type detachedVolume struct {
	tree   int
	device deviceID
}

func (v detachedVolume) close() { unix.Close(v.tree) }

var errVolumeNotMounted = errors.New("the volume is not mounted in its sidecar")

// detachVolume copies the volume's mount out of its sidecar's namespace. The
// copy is read-only when asked, and private, so that nothing mounted under it
// later propagates anywhere; both are set before it is attached, so the job
// never sees it otherwise.
func detachVolume(sidecar process, volumePath string, readonly bool) (detachedVolume, error) {
	root, device, err := openVolumeRoot(sidecar, volumePath)
	if err != nil {
		return detachedVolume{}, err
	}
	defer unix.Close(root)
	tree, err := unix.OpenTree(root, "", unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC|unix.AT_EMPTY_PATH)
	if err != nil {
		return detachedVolume{}, fmt.Errorf("copy the volume's mount: %w", err)
	}
	attributes := unix.MountAttr{Propagation: unix.MS_PRIVATE}
	if readonly {
		attributes.Attr_set = unix.MOUNT_ATTR_RDONLY
	}
	if err := unix.MountSetattr(tree, "", unix.AT_EMPTY_PATH, &attributes); err != nil {
		unix.Close(tree)
		return detachedVolume{}, fmt.Errorf("restrict the volume's mount: %w", err)
	}
	return detachedVolume{tree: tree, device: device}, nil
}

// volumeDevice returns the device of the volume's filesystem, or nil when the
// volume is no longer mounted in its sidecar.
func volumeDevice(sidecar process, volumePath string) (*deviceID, error) {
	root, device, err := openVolumeRoot(sidecar, volumePath)
	if errors.Is(err, errVolumeNotMounted) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	unix.Close(root)
	return &device, nil
}

// openVolumeRoot joins the sidecar's mount namespace and opens the volume's
// mount there. Only the node writes the sidecar's filesystem, so its paths can
// be taken as they are; a symlink on one would be a mistake, and is refused.
func openVolumeRoot(sidecar process, volumePath string) (int, deviceID, error) {
	if err := sidecar.enterMountNamespace(); err != nil {
		return -1, deviceID{}, fmt.Errorf("volume sidecar: %w", err)
	}
	how := unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_NO_SYMLINKS,
	}
	root, err := unix.Openat2(unix.AT_FDCWD, volumePath, &how)
	if errors.Is(err, unix.ENOENT) {
		return -1, deviceID{}, errVolumeNotMounted
	}
	if err != nil {
		return -1, deviceID{}, fmt.Errorf("open volume at %s: %w", volumePath, err)
	}
	stat, err := statMount(root)
	if err == nil && !stat.isMountRoot {
		err = errVolumeNotMounted
	}
	if err != nil {
		unix.Close(root)
		return -1, deviceID{}, err
	}
	return root, stat.device, nil
}
