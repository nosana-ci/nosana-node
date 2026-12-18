package main

import (
	"reflect"
	"strings"
	"testing"
)

const (
	jobContainer     = "1111111111111111111111111111111111111111111111111111111111111111"
	sidecarContainer = "2222222222222222222222222222222222222222222222222222222222222222"
	jobArg           = "7:" + jobContainer
	sidecarArg       = "88:" + sidecarContainer
)

func TestParseCommand(t *testing.T) {
	job := processRef{pid: 7, container: jobContainer}
	volume := volumeSource{sidecar: processRef{pid: 88, container: sidecarContainer}, path: "/mnt/rclone/data"}
	cases := []struct {
		name string
		args []string
		want command
	}{
		{"bind", []string{"bind", jobArg, "/home/data", sidecarArg, "/mnt/rclone/data"}, bindCommand{job: job, target: "/home/data", volume: volume}},
		{"bind read-only", []string{"bind", "--readonly", jobArg, "/data", sidecarArg, "/mnt/rclone/data"}, bindCommand{job: job, target: "/data", volume: volume, readonly: true}},
		{"bind with reserved roots", []string{"bind", "--reserved", "/proc", "--reserved=/home/volumes", jobArg, "/data", sidecarArg, "/mnt/rclone/data"}, bindCommand{job: job, target: "/data", volume: volume, reserved: reservedRoots{"/proc", "/home/volumes"}}},
		{"unbind", []string{"unbind", jobArg, "/data", sidecarArg, "/mnt/rclone/data"}, unbindCommand{job: job, target: "/data", volume: &volume}},
		{"unbind without a sidecar", []string{"unbind", jobArg, "/data"}, unbindCommand{job: job, target: "/data"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseCommand(tc.args)
			if err != nil {
				t.Fatalf("parseCommand(%q): %v", tc.args, err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("parseCommand(%q) = %#v, want %#v", tc.args, got, tc.want)
			}
		})
	}
}

func TestParseCommandRejects(t *testing.T) {
	cases := map[string][]string{
		"no arguments":             {},
		"missing target":           {"bind", jobArg},
		"bind without volume":      {"bind", jobArg, "/data"},
		"bind without path":        {"bind", jobArg, "/data", sidecarArg},
		"pid without container":    {"bind", "7", "/data", sidecarArg, "/v"},
		"empty container":          {"bind", "7:", "/data", sidecarArg, "/v"},
		"short container":          {"bind", "7:abc123", "/data", sidecarArg, "/v"},
		"uppercase container":      {"bind", "7:" + strings.ToUpper(strings.Repeat("a", 64)), "/data", sidecarArg, "/v"},
		"container with path":      {"bind", "7:../" + jobContainer, "/data", sidecarArg, "/v"},
		"zero pid":                 {"bind", "0:" + jobContainer, "/data", sidecarArg, "/v"},
		"negative pid":             {"bind", "-1:" + jobContainer, "/data", sidecarArg, "/v"},
		"pid with path":            {"bind", "7/../1:" + jobContainer, "/data", sidecarArg, "/v"},
		"zero volume pid":          {"bind", jobArg, "/data", "0:" + sidecarContainer, "/v"},
		"volume without container": {"bind", jobArg, "/data", "88", "/v"},
		"unknown verb":             {"mount", jobArg, "/data", sidecarArg, "/v"},
		"unknown flag":             {"bind", "--rw", jobArg, "/data", sidecarArg, "/v"},
		"flag after arguments":     {"bind", jobArg, "/data", sidecarArg, "/v", "--readonly"},
		"relative reserved root":   {"bind", "--reserved", "proc", jobArg, "/data", sidecarArg, "/v"},
		"reserved root /":          {"bind", "--reserved", "/", jobArg, "/data", sidecarArg, "/v"},
		"unbind with flag":         {"unbind", "--readonly", jobArg, "/data", sidecarArg, "/v"},
		"unbind with pid only":     {"unbind", jobArg, "/data", sidecarArg},
		"relative target":          {"bind", jobArg, "data", sidecarArg, "/v"},
		"root target":              {"bind", jobArg, "/", sidecarArg, "/v"},
		"dot-dot in target":        {"bind", jobArg, "/home/../etc", sidecarArg, "/v"},
		"trailing slash":           {"bind", jobArg, "/data/", sidecarArg, "/v"},
		"relative volume path":     {"bind", jobArg, "/data", sidecarArg, "v"},
		"dot-dot in volume path":   {"unbind", jobArg, "/data", sidecarArg, "/volumes/../etc"},
	}
	for name, args := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := parseCommand(args); err == nil {
				t.Fatalf("parseCommand(%q) succeeded, want an error", args)
			}
		})
	}
}

func TestRunRejectsBadUsageBeforeTouchingNamespaces(t *testing.T) {
	if code := run([]string{"bind", jobArg, "relative", sidecarArg, "/v"}, &discard{}); code != exitUsage {
		t.Fatalf("run exit = %d, want %d", code, exitUsage)
	}
}

type discard struct{}

func (*discard) Write(p []byte) (int, error) { return len(p), nil }
