package main

import (
	"os"
	"strings"
	"testing"
)

func TestBelongsToContainer(t *testing.T) {
	id := strings.Repeat("ab", 32)
	other := strings.Repeat("cd", 32)
	cases := []struct {
		name    string
		cgroups string
		want    bool
	}{
		{"docker, systemd driver", "0::/system.slice/docker-" + id + ".scope\n", true},
		{"docker, cgroupfs driver", "0::/docker/" + id + "\n", true},
		{"podman", "0::/machine.slice/libpod-" + id + ".scope/container\n", true},
		{"seen from another cgroup namespace", "0::/../../system.slice/docker-" + id + ".scope\n", true},
		{"cgroup v1", "12:pids:/docker/" + id + "\n1:name=systemd:/docker/" + id + "\n", true},
		{"another container", "0::/system.slice/docker-" + other + ".scope\n", false},
		{"a host process", "0::/user.slice/user-1000.slice/session-1.scope\n", false},
		{"the id only in a controller name", "12:" + id + ":/\n", false},
		{"empty", "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := belongsToContainer(tc.cgroups, id); got != tc.want {
				t.Fatalf("belongsToContainer(%q) = %v, want %v", tc.cgroups, got, tc.want)
			}
		})
	}
}

func TestOpenProcessRefusesAProcessOutsideTheContainer(t *testing.T) {
	ref := processRef{pid: os.Getpid(), container: strings.Repeat("ab", 32)}
	if p, err := openProcess(ref); err == nil {
		p.close()
		t.Fatal("openProcess accepted this test's process as a container's")
	}
}
