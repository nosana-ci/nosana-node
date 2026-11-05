#!/usr/bin/env bash
# Base build, stage 1: the base packages (socat is the guest end of the host.sock
# bridge) and the apt keyring directory the later scripts use.
set -euo pipefail

install_packages() {
  apt-get update
  apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    jq \
    socat
}

main() {
  # apt must not race the cloud image's first-boot setup.
  cloud-init status --wait || true
  install_packages
  install -d -m 0755 /etc/apt/keyrings
}

main "$@"
