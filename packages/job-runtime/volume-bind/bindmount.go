package main

import (
	"fmt"
	"strconv"

	"golang.org/x/sys/unix"
)

// execute mounts the volume at the target, creating the target's missing
// directories, and hides whatever the target held. It does nothing when the
// volume is already mounted there, so it is safe to repeat.
func (c bindCommand) execute() error {
	job, err := openProcess(c.job)
	if err != nil {
		return err
	}
	defer job.close()
	descriptors, err := openOwnDescriptors()
	if err != nil {
		return err
	}
	defer unix.Close(descriptors)
	sidecar, err := openProcess(c.volume.sidecar)
	if err != nil {
		return err
	}
	defer sidecar.close()
	volume, err := detachVolume(sidecar, c.volume.path, c.readonly)
	if err != nil {
		return err
	}
	defer volume.close()
	if err := job.enterMountNamespace(); err != nil {
		return fmt.Errorf("job: %w", err)
	}
	target, err := makeTarget(c.target, c.reserved, descriptors)
	if err != nil {
		return err
	}
	defer unix.Close(target)
	return attach(volume, target, job.readMountInfo)
}

func attach(volume detachedVolume, target int, mounts mountTable) error {
	stat, err := statMount(target)
	if err != nil {
		return err
	}
	if stat.isMountRoot && stat.device == volume.device {
		return nil
	}
	parent, err := mountByID(mounts, stat.mountID)
	if err != nil {
		return err
	}
	if parent.shared {
		return &targetUnusableError{reason: "the target is on a shared mount, from which the volume would propagate out of the container"}
	}
	err = unix.MoveMount(volume.tree, "", target, "", unix.MOVE_MOUNT_F_EMPTY_PATH|unix.MOVE_MOUNT_T_EMPTY_PATH)
	if err != nil {
		return fmt.Errorf("mount the volume: %w", err)
	}
	return nil
}

// execute removes the mount at the target when it is the volume's, or a dead
// FUSE mount (its server gone), which is unusable whoever made it. Any other
// mount there, such as one of the job's own volumes, is left alone.
func (c unbindCommand) execute() error {
	job, err := openProcess(c.job)
	if err != nil {
		return err
	}
	defer job.close()
	descriptors, err := openOwnDescriptors()
	if err != nil {
		return err
	}
	defer unix.Close(descriptors)
	device, err := c.volumeDevice()
	if err != nil {
		return err
	}
	if err := job.enterMountNamespace(); err != nil {
		return fmt.Errorf("job: %w", err)
	}
	target, found, err := openTarget(c.target)
	if err != nil || !found {
		return err
	}
	defer unix.Close(target)
	remove, err := isVolumeMountAt(target, device, job.readMountInfo)
	if err != nil || !remove {
		return err
	}
	return detachMount(descriptors, target)
}

func (c unbindCommand) volumeDevice() (*deviceID, error) {
	if c.volume == nil {
		return nil, nil
	}
	sidecar, err := openProcess(c.volume.sidecar)
	if err != nil {
		return nil, err
	}
	defer sidecar.close()
	return volumeDevice(sidecar, c.volume.path)
}

func isVolumeMountAt(target int, volume *deviceID, mounts mountTable) (bool, error) {
	stat, err := statMount(target)
	if err != nil || !stat.isMountRoot {
		return false, err
	}
	top, err := mountByID(mounts, stat.mountID)
	if err != nil {
		return false, err
	}
	return isRemovable(stat, volume, top, top.isFuse() && isDead(target)), nil
}

// isRemovable decides whether unbind takes down the mount at the target. Only
// two kinds qualify, and the job can make neither: a mount of the volume's own
// filesystem, and a dead FUSE mount. So no protective mount of the container
// runtime, such as a read-only /proc/sys, can be removed, whatever the job
// puts at the target's path.
func isRemovable(stat mountStat, volume *deviceID, top mountEntry, dead bool) bool {
	if !stat.isMountRoot {
		return false
	}
	if volume != nil && stat.device == *volume {
		return true
	}
	return top.isFuse() && dead
}

// detachMount unmounts the mount whose root fd is. umount(2) takes a path, and
// the job could move another mount onto any path after the checks, so the path
// given is fd's own magic link under this program's /proc/self/fd
// (descriptors, see openOwnDescriptors), which leads to exactly
// that mount. The open fd holds the mount busy, so the unmount is lazy: the
// path is freed at once, and the mount once its last user lets go, as a
// container stop would.
func detachMount(descriptors, fd int) error {
	if err := unix.Fchdir(descriptors); err != nil {
		return fmt.Errorf("enter own descriptors: %w", err)
	}
	if err := unix.Unmount(strconv.Itoa(fd), unix.MNT_DETACH); err != nil {
		return fmt.Errorf("unmount the volume: %w", err)
	}
	return nil
}
