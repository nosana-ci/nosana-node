package main

import (
	"errors"
	"fmt"

	"golang.org/x/sys/unix"
)

// deviceID identifies a filesystem: every mount of one filesystem, bind
// mounts and clones included, has its device, and no other mount has it.
type deviceID struct{ major, minor uint32 }

type mountStat struct {
	mountID uint64
	device  deviceID
	// isMountRoot is set when the file is the root of its mount, as a mount
	// point reached by path always is.
	isMountRoot bool
}

var errMountIDsUnsupported = errors.New("the kernel does not report mount IDs (Linux 5.8 or later is needed)")

// statMount reads the mount and device of the open file fd without asking its
// filesystem (AT_STATX_DONT_SYNC), so it works on a dead FUSE mount too.
func statMount(fd int) (mountStat, error) {
	var stat unix.Statx_t
	err := unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_DONT_SYNC, unix.STATX_MNT_ID, &stat)
	if err != nil {
		return mountStat{}, fmt.Errorf("inspect mount: %w", err)
	}
	if stat.Mask&unix.STATX_MNT_ID == 0 || stat.Attributes_mask&unix.STATX_ATTR_MOUNT_ROOT == 0 {
		return mountStat{}, errMountIDsUnsupported
	}
	return mountStat{
		mountID:     stat.Mnt_id,
		device:      deviceID{major: stat.Dev_major, minor: stat.Dev_minor},
		isMountRoot: stat.Attributes&unix.STATX_ATTR_MOUNT_ROOT != 0,
	}, nil
}

// isDead reports whether fd is on a FUSE mount whose server is gone, which
// answers every request with ENOTCONN.
func isDead(fd int) bool {
	var stat unix.Statx_t
	err := unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_FORCE_SYNC, unix.STATX_TYPE, &stat)
	return errors.Is(err, unix.ENOTCONN)
}
