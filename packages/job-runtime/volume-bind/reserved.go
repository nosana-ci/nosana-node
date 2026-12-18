package main

import (
	"errors"
	"strings"
)

// reservedRoots are container paths no volume may be mounted on, over or
// under, as the caller lists them with --reserved. They are checked against
// the directories the target actually resolves to, symlinks included.
type reservedRoots []string

func (r *reservedRoots) String() string { return strings.Join(*r, ",") }

func (r *reservedRoots) Set(root string) error {
	if !isCleanAbsolute(root) {
		return errors.New("a reserved path must be a clean absolute path")
	}
	*r = append(*r, root)
	return nil
}

// containing returns the reserved root that dir is, or lies under.
func (r reservedRoots) containing(dir string) (string, bool) {
	for _, root := range r {
		if isWithin(dir, root) {
			return root, true
		}
	}
	return "", false
}

// overlapping returns the reserved root that dir is, lies under or holds.
func (r reservedRoots) overlapping(dir string) (string, bool) {
	for _, root := range r {
		if isWithin(dir, root) || isWithin(root, dir) {
			return root, true
		}
	}
	return "", false
}

// isWithin reports whether dir is root or lies under it; everything lies
// under `/`.
func isWithin(dir, root string) bool {
	return dir == root || root == "/" || strings.HasPrefix(dir, root+"/")
}
