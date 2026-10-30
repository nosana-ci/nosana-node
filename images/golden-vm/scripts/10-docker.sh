#!/usr/bin/env bash
# Base build, stage 1: Docker engine, from Docker's apt repo. It runs the job
# runtime sidecar, which runs the job's containers beside it.
set -euo pipefail

add_docker_repo() {
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  # shellcheck source=/dev/null
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    >/etc/apt/sources.list.d/docker.list
}

install_docker() {
  apt-get update
  apt-get install -y --no-install-recommends \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin
}

main() {
  add_docker_repo
  install_docker
  systemctl enable docker
}

main "$@"
