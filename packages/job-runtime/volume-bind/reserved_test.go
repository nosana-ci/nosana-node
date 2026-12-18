package main

import "testing"

func TestReservedRoots(t *testing.T) {
	reserved := reservedRoots{"/proc", "/dev", "/home/volumes"}
	cases := []struct {
		dir                     string
		containing, overlapping bool
	}{
		{"/proc", true, true},
		{"/proc/sys/kernel", true, true},
		{"/dev/shm", true, true},
		{"/home/volumes/.bind/data", true, true},
		{"/home", false, true},
		{"/processes", false, false},
		{"/home/data", false, false},
		{"/", false, true},
	}
	for _, tc := range cases {
		if _, got := reserved.containing(tc.dir); got != tc.containing {
			t.Errorf("containing(%q) = %v, want %v", tc.dir, got, tc.containing)
		}
		if _, got := reserved.overlapping(tc.dir); got != tc.overlapping {
			t.Errorf("overlapping(%q) = %v, want %v", tc.dir, got, tc.overlapping)
		}
	}
}
