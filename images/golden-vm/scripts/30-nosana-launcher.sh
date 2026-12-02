#!/usr/bin/env bash
# Launcher build, stage 2: the baseline images in the guest's docker, and the
# units and scripts from files/ (uploaded to /tmp by launcher.pkr.hcl).
# Env: JOB_RUNTIME_IMAGE, FRP_SERVER_IMAGE, RESOURCE_MANAGER_IMAGE (build.sh
# reads them from .env). They only seed the layer cache: a VM runs the runtime tag
# the node names at boot.
set -euo pipefail

pull_baseline_images() {
  local image
  for image in "$JOB_RUNTIME_IMAGE" "$FRP_SERVER_IMAGE" "$RESOURCE_MANAGER_IMAGE"; do
    docker pull "$image"
  done
}

install_files() {
  install -d -m 0755 /var/lib/nosana
  install -m 0644 /tmp/nosana-host-bridge.service /etc/systemd/system/nosana-host-bridge.service
  install -m 0644 /tmp/nosana-job-runtime.service /etc/systemd/system/nosana-job-runtime.service
  install -m 0755 /tmp/nosana-job-runtime /usr/local/sbin/nosana-job-runtime
  install -m 0644 /tmp/nosana-nvidia-runtime.service /etc/systemd/system/nosana-nvidia-runtime.service
  install -m 0644 /tmp/nosana-cc-ready.service /etc/systemd/system/nosana-cc-ready.service
  install -m 0644 /tmp/nosana-containers.slice /etc/systemd/system/nosana-containers.slice
  install -m 0755 /tmp/nosana-container-memory /usr/local/sbin/nosana-container-memory
  install -m 0644 /tmp/nosana-container-memory.service /etc/systemd/system/nosana-container-memory.service
}

# Puts every container under nosana-containers.slice, merged into the daemon.json
# nvidia-ctk wrote in the base build (absent on a CPU-only image); dockerd reads
# it at the next boot.
set_container_cgroup_parent() {
  [ -s /etc/docker/daemon.json ] || echo '{}' >/etc/docker/daemon.json
  jq '."cgroup-parent" = "nosana-containers.slice"' /etc/docker/daemon.json >/tmp/daemon.json
  mv /tmp/daemon.json /etc/docker/daemon.json
}

enable_units() {
  systemctl enable nosana-host-bridge.service
  systemctl enable nosana-job-runtime.service
  systemctl enable nosana-nvidia-runtime.service
  systemctl enable nosana-cc-ready.service
  systemctl enable nosana-container-memory.service
}

main() {
  : "${JOB_RUNTIME_IMAGE:?set job_runtime_image (build.sh reads it from .env)}"
  : "${FRP_SERVER_IMAGE:?set frp_image (build.sh reads it from .env)}"
  : "${RESOURCE_MANAGER_IMAGE:?set resource_manager_image (build.sh reads it from .env)}"
  # A fresh boot of the base image: cloud-init may still be finishing.
  cloud-init status --wait || true
  pull_baseline_images
  install_files
  set_container_cgroup_parent
  enable_units
}

main "$@"
