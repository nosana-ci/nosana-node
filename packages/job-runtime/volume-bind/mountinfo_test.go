package main

import (
	"errors"
	"testing"
)

const sampleMountInfo = `818 782 0:69 / / rw,relatime master:1 - overlay overlay rw
831 818 0:71 / /home/volumes/.bind/data ro,relatime master:700 - fuse.rclone data rw
832 818 0:72 / /proc rw,nosuid - proc proc rw
833 832 0:72 /sys /proc/sys ro,nosuid - proc proc rw
840 818 0:71 / /home/data rw,relatime shared:5 master:700 - fuse.rclone data rw
841 818 0:80 / /home/with\040space rw - fuse fuse rw
`

func TestParseMountInfoReadsIDTypeAndSharing(t *testing.T) {
	entries := parseMountInfo(sampleMountInfo)
	want := []mountEntry{
		{id: 818, fsType: "overlay"},
		{id: 831, fsType: "fuse.rclone"},
		{id: 832, fsType: "proc"},
		{id: 833, fsType: "proc"},
		{id: 840, fsType: "fuse.rclone", shared: true},
		{id: 841, fsType: "fuse"},
	}
	if len(entries) != len(want) {
		t.Fatalf("parsed %d entries, want %d", len(entries), len(want))
	}
	for i := range want {
		if entries[i] != want[i] {
			t.Errorf("entry %d = %+v, want %+v", i, entries[i], want[i])
		}
	}
}

func TestParseMountInfoSkipsLinesWithoutSeparator(t *testing.T) {
	if entries := parseMountInfo("1 0 0:1 / / rw shared:1 overlay overlay rw\n"); len(entries) != 0 {
		t.Fatalf("parsed %+v from a line without `-`", entries)
	}
}

func TestMountEntryIsFuse(t *testing.T) {
	for fsType, want := range map[string]bool{"fuse": true, "fuse.rclone": true, "fuseblk": false, "proc": false, "tmpfs": false} {
		if got := (mountEntry{fsType: fsType}).isFuse(); got != want {
			t.Errorf("isFuse(%q) = %v, want %v", fsType, got, want)
		}
	}
}

func TestMountByID(t *testing.T) {
	table := func() (string, error) { return sampleMountInfo, nil }
	entry, err := mountByID(table, 833)
	if err != nil || entry.fsType != "proc" {
		t.Fatalf("mountByID(833) = %+v, %v; want the /proc/sys mount", entry, err)
	}
	if _, err := mountByID(table, 999); err == nil {
		t.Fatal("mountByID found a mount that is not in the table")
	}
	failing := func() (string, error) { return "", errors.New("gone") }
	if _, err := mountByID(failing, 818); err == nil {
		t.Fatal("mountByID hid a failure to read the table")
	}
}
