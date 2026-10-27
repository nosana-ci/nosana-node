#!/usr/bin/env bash
# Base packages. Waits for cloud-init to finish first so apt isn't racing the
# first-boot setup of the cloud image.
set -euo pipefail

cloud-init status --wait || true

apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  jq \
  socat

install -d -m 0755 /etc/apt/keyrings
