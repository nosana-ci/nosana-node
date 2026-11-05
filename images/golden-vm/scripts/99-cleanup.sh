#!/usr/bin/env bash
# Launcher build, last step: de-identify and shrink the image, so every boot from
# it is a clean first boot.
set -euo pipefail

clean_apt() {
  apt-get clean
  rm -rf /var/lib/apt/lists/*
  rm -f /tmp/nosana-*
}

# So the node's cloud-init seed is treated as a first boot.
reset_cloud_init() {
  cloud-init clean --logs --seed || true
  rm -rf /var/lib/cloud/instances/* /var/lib/cloud/instance 2>/dev/null || true
}

# Zeroes free space, for a smaller qcow2.
zero_free_space() {
  fstrim -av 2>/dev/null || {
    dd if=/dev/zero of=/EMPTY bs=1M 2>/dev/null || true
    rm -f /EMPTY
  }
}

main() {
  clean_apt
  reset_cloud_init
  # A fresh machine-id per clone.
  truncate -s 0 /etc/machine-id || true
  zero_free_space
  sync
}

main "$@"
