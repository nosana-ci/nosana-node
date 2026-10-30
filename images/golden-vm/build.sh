#!/usr/bin/env bash
# Build the Nosana golden VM image with Packer, in two cached stages:
#
#   stage 1 (base):     Ubuntu + docker + NVIDIA + socat — expensive, stable.
#                       Cached by a content hash of the base scripts/config; only
#                       rebuilt when those change (or FORCE_BASE=1).
#   stage 2 (launcher): the launcher units + the baseline image pulls on the
#                       cached base — cheap. Skips docker + the NVIDIA build.
#
#   ./build.sh                              # defaults (GPU image, kvm)
#   ./build.sh -var install_nvidia=false    # CPU-only (also changes the base)
#   ./build.sh -var image_version=<v>       # output/<v>/nosana-golden-<v>.qcow2
#   FORCE_BASE=1 ./build.sh                 # rebuild the base even on a cache hit
#
# The baseline images pre-pulled into the guest (the job runtime, frpc,
# resource-manager) default to the repo's .env JOB_RUNTIME_IMAGE,
# FRP_SERVER_IMAGE and RESOURCE_MANAGER_IMAGE; -var job_runtime_image=... (and
# frp_image, resource_manager_image) override them. They only seed the layer
# cache: a VM runs the runtime tag the node names at boot.
#
# Requires: packer, qemu-system-x86_64, and (for accelerator=kvm) /dev/kvm.
#
# NOTE on the base cache key: it is a content hash of the base scripts + pkr
# config files — and that includes the PINNED base image identity
# (source_image_url + the literal source_image_checksum sha256 in
# variables.pkr.hcl), so re-pinning the base image busts the base cache and no
# `current/`-style moving upstream can pair with a stale cached base. Overriding a
# base-affecting var on the CLI (install_nvidia, nvidia_driver_branch, source
# image) is NOT reflected in the hash — set those in variables.pkr.hcl, or use
# FORCE_BASE=1, to avoid a stale base cache hit.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$here"

# A value from the repo's .env, its surrounding quotes dropped.
env_value() {
  sed -n "s/^$1=//p" "$repo_root/.env" | tail -n 1 | sed 's/^"\(.*\)"$/\1/'
}
image_args=(
  -var "job_runtime_image=$(env_value JOB_RUNTIME_IMAGE)"
  -var "frp_image=$(env_value FRP_SERVER_IMAGE)"
  -var "resource_manager_image=$(env_value RESOURCE_MANAGER_IMAGE)"
)

echo "==> packer init"
packer init .

# --- stage 1: base (cached) ------------------------------------------------
# Cache key = hash of the files that define the base — the base scripts, base.pkr.hcl,
# source.pkr.hcl (the build VM) and variables.pkr.hcl (which carries the pinned
# source_image_url + literal source_image_checksum digest). Change any of them —
# including re-pinning the base image — and the base rebuilds; otherwise an
# existing base artifact is reused as-is.
base_hash="$(cat scripts/00-base.sh scripts/10-docker.sh scripts/20-nvidia.sh \
                 base.pkr.hcl source.pkr.hcl variables.pkr.hcl | shasum -a 256 | cut -c1-12)"
base_img="${here}/output/base/${base_hash}/nosana-base-${base_hash}.qcow2"

if [ -f "$base_img" ] && [ "${FORCE_BASE:-0}" != "1" ]; then
  echo "==> base cache HIT (${base_hash}) — skipping stage 1 (docker + nvidia)"
else
  echo "==> base cache MISS (${base_hash}) — building base (docker + nvidia)…"
  rm -rf "${here}/output/base/${base_hash}"
  packer build -only=base.qemu.nosana -var "base_version=${base_hash}" "$@" .
fi

# --- stage 2: launcher (on the base) ---------------------------------------
# The .env images come first so a -var in "$@" overrides them.
echo "==> building golden image (launcher layer) from base ${base_hash}"
packer build -force -only=launcher.qemu.nosana -var "base_image=${base_img}" \
  "${image_args[@]}" "$@" .
