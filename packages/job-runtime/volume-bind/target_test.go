package main

import (
	"errors"
	"fmt"
	"testing"

	"golang.org/x/sys/unix"
)

func TestDescribeTargetErrorBlamesTheJobOnlyForItsOwnPaths(t *testing.T) {
	for _, errno := range unusableTargetErrors {
		err := describeTargetError("/data", fmt.Errorf("wrapped: %w", errno))
		if exitCodeFor(err) != exitTargetUnusable {
			t.Errorf("%v: exit code %d, want %d", errno, exitCodeFor(err), exitTargetUnusable)
		}
	}
	err := describeTargetError("/data", unix.EPERM)
	if exitCodeFor(err) != exitFailed || !errors.Is(err, unix.EPERM) {
		t.Fatalf("EPERM: got %v (exit %d), want a failure that keeps the cause", err, exitCodeFor(err))
	}
}
