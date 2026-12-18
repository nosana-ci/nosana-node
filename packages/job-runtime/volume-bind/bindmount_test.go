package main

import "testing"

func TestIsRemovable(t *testing.T) {
	volume := deviceID{major: 0, minor: 71}
	other := deviceID{major: 0, minor: 72}
	fuse := mountEntry{fsType: "fuse.rclone"}
	proc := mountEntry{fsType: "proc"}
	cases := []struct {
		name   string
		stat   mountStat
		volume *deviceID
		top    mountEntry
		dead   bool
		want   bool
	}{
		{"the volume's mount", mountStat{device: volume, isMountRoot: true}, &volume, fuse, false, true},
		{"inside the volume, not its root", mountStat{device: volume}, &volume, fuse, false, false},
		{"another live FUSE mount", mountStat{device: other, isMountRoot: true}, &volume, fuse, false, false},
		{"a dead FUSE mount", mountStat{device: other, isMountRoot: true}, &volume, fuse, true, true},
		{"a dead FUSE mount, sidecar gone", mountStat{device: other, isMountRoot: true}, nil, fuse, true, true},
		{"a live FUSE mount, sidecar gone", mountStat{device: other, isMountRoot: true}, nil, fuse, false, false},
		{"a protective /proc/sys mount", mountStat{device: other, isMountRoot: true}, &volume, proc, false, false},
		{"a protective mount, sidecar gone", mountStat{device: other, isMountRoot: true}, nil, proc, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isRemovable(tc.stat, tc.volume, tc.top, tc.dead); got != tc.want {
				t.Fatalf("isRemovable = %v, want %v", got, tc.want)
			}
		})
	}
}
