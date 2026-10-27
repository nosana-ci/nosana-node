#!/usr/bin/env bash
# De-identify + shrink the image so every boot from it is a clean first boot.
set -euo pipefail

apt-get clean
rm -rf /var/lib/apt/lists/*
rm -f /tmp/nosana-*

# Reset cloud-init so the host's injected seed is treated as first boot.
cloud-init clean --logs --seed || true
rm -rf /var/lib/cloud/instances/* /var/lib/cloud/instance 2>/dev/null || true

# Fresh machine-id per clone.
truncate -s 0 /etc/machine-id || true

# Zero free space for better qcow2 compaction.
fstrim -av 2>/dev/null || { dd if=/dev/zero of=/EMPTY bs=1M 2>/dev/null || true; rm -f /EMPTY; }
sync
