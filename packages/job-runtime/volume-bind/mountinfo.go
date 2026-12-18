package main

import (
	"fmt"
	"strconv"
	"strings"
)

// mountTable reads a mount namespace's mounts, in mountinfo form (see proc(5)).
type mountTable func() (string, error)

// mountEntry is what volume-bind needs of one mountinfo line. The kernel
// writes every field, so a container cannot forge one.
type mountEntry struct {
	id     uint64
	fsType string
	// shared is set for a mount in a peer group: a mount made under it would
	// propagate to its peers, out of the container.
	shared bool
}

func (e mountEntry) isFuse() bool {
	return e.fsType == "fuse" || strings.HasPrefix(e.fsType, "fuse.")
}

func mountByID(mounts mountTable, id uint64) (mountEntry, error) {
	raw, err := mounts()
	if err != nil {
		return mountEntry{}, err
	}
	for _, entry := range parseMountInfo(raw) {
		if entry.id == id {
			return entry, nil
		}
	}
	return mountEntry{}, fmt.Errorf("mount %d is not in the mount table", id)
}

// parseMountInfo reads each line's mount ID, optional fields and filesystem
// type (see proc(5)); lines without them are skipped.
func parseMountInfo(raw string) []mountEntry {
	var entries []mountEntry
	for _, line := range strings.Split(raw, "\n") {
		if entry, ok := parseMountLine(strings.Fields(line)); ok {
			entries = append(entries, entry)
		}
	}
	return entries
}

// optionalFieldsStart is where a line's optional fields begin, after mount ID,
// parent ID, major:minor, root, mount point and mount options. A lone `-`
// ends them.
const optionalFieldsStart = 6

func parseMountLine(fields []string) (mountEntry, bool) {
	separator := -1
	for i := optionalFieldsStart; i < len(fields); i++ {
		if fields[i] == "-" {
			separator = i
			break
		}
	}
	if separator < 0 || separator+1 >= len(fields) {
		return mountEntry{}, false
	}
	id, err := strconv.ParseUint(fields[0], 10, 64)
	if err != nil {
		return mountEntry{}, false
	}
	entry := mountEntry{id: id, fsType: fields[separator+1]}
	for _, tag := range fields[optionalFieldsStart:separator] {
		entry.shared = entry.shared || strings.HasPrefix(tag, "shared:")
	}
	return entry, true
}
