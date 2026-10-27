#!/usr/bin/env bash
# The launcher: the units that run a job's runtime sidecar (nosana/job-runtime)
# in this VM, and the baseline images in the guest's docker.
#
# The runtime is NOT baked in: at boot nosana-job-runtime pulls the tag the node
# names in /var/lib/nosana/runtime.env, so a runtime release needs no image
# rebuild. The tags pulled here only seed the layer cache, so that pull fetches
# the changed layers (and frpc / resource-manager are usually there already).
set -euo pipefail

: "${JOB_RUNTIME_IMAGE:?set job_runtime_image (build.sh reads it from .env)}"
: "${FRP_SERVER_IMAGE:?set frp_image (build.sh reads it from .env)}"
: "${RESOURCE_MANAGER_IMAGE:?set resource_manager_image (build.sh reads it from .env)}"

# This runs in stage 2 on a fresh boot of the base image, so cloud-init may still
# be finishing — wait it out before touching docker or apt (same guard as
# 00-base.sh).
cloud-init status --wait || true

for image in "$JOB_RUNTIME_IMAGE" "$FRP_SERVER_IMAGE" "$RESOURCE_MANAGER_IMAGE"; do
  docker pull "$image"
done

# The two job units, both gated on the seed cloud-init writes
# (/var/lib/nosana/host/seed.json), so an image booted without one stays a plain
# interactive box.
install -d -m 0755 /var/lib/nosana
install -m 0644 /tmp/nosana-host-bridge.service /etc/systemd/system/nosana-host-bridge.service
install -m 0644 /tmp/nosana-job-runtime.service /etc/systemd/system/nosana-job-runtime.service
install -m 0755 /tmp/nosana-job-runtime /usr/local/sbin/nosana-job-runtime

# Makes the nvidia container runtime docker's default before dockerd starts, so
# GPU containers get the driver + nvidia-smi injected (base only registers the
# runtime, it doesn't set it as default).
install -m 0644 /tmp/nosana-nvidia-runtime.service /etc/systemd/system/nosana-nvidia-runtime.service

# One memory budget for every container (see files/nosana-container-memory).
install -m 0644 /tmp/nosana-containers.slice /etc/systemd/system/nosana-containers.slice
install -m 0755 /tmp/nosana-container-memory /usr/local/sbin/nosana-container-memory
install -m 0644 /tmp/nosana-container-memory.service /etc/systemd/system/nosana-container-memory.service

# Merged into the daemon.json nvidia-ctk wrote in the base build (absent on a
# CPU-only image); dockerd reads it at the next boot.
[ -s /etc/docker/daemon.json ] || echo '{}' > /etc/docker/daemon.json
jq '."cgroup-parent" = "nosana-containers.slice"' /etc/docker/daemon.json > /tmp/daemon.json
mv /tmp/daemon.json /etc/docker/daemon.json

systemctl enable nosana-host-bridge.service
systemctl enable nosana-job-runtime.service
systemctl enable nosana-nvidia-runtime.service
systemctl enable nosana-container-memory.service
