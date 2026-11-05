#!/usr/bin/env bash
# Build the Nosana golden VM image with Packer, in two stages:
#   1. base (base.pkr.hcl): Ubuntu, docker, NVIDIA, socat. Slow; cached under
#      output/base/<hash>/ by a hash of the files that define it.
#   2. launcher (launcher.pkr.hcl): the units, the launcher and the baseline image
#      pulls on that base. Runs every time; output/<image_version>/nosana-golden-<image_version>.qcow2.
#
# Usage: ./build.sh [packer -var args...]   e.g. -var install_nvidia=false,
#        -var image_version=<v>, -var job_runtime_image=<tag>
# Env: FORCE_BASE=1 rebuilds the base on a cache hit.
# Reads JOB_RUNTIME_IMAGE, FRP_SERVER_IMAGE and RESOURCE_MANAGER_IMAGE from the
# repo's .env as the baseline images (a -var overrides them).
# Requires packer, qemu-system-x86_64 and, for accelerator=kvm, /dev/kvm.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
# What the base cache key hashes. variables.pkr.hcl carries the pinned source
# image, so re-pinning it rebuilds the base; a base var overridden on the command
# line is not hashed (use FORCE_BASE=1).
BASE_FILES=(
  scripts/00-base.sh scripts/10-docker.sh scripts/20-nvidia.sh
  base.pkr.hcl source.pkr.hcl variables.pkr.hcl
)

# A value from the repo's .env, its surrounding quotes dropped.
env_value() {
  sed -n "s/^$1=//p" "$REPO_ROOT/.env" | tail -n 1 | sed 's/^"\(.*\)"$/\1/'
}

# Sets IMAGE_ARGS to the packer -var args of the baseline images in .env.
read_baseline_images() {
  IMAGE_ARGS=(
    -var "job_runtime_image=$(env_value JOB_RUNTIME_IMAGE)"
    -var "frp_image=$(env_value FRP_SERVER_IMAGE)"
    -var "resource_manager_image=$(env_value RESOURCE_MANAGER_IMAGE)"
  )
}

hash_base() {
  cat "${BASE_FILES[@]}" | shasum -a 256 | cut -c1-12
}

base_image_path() {
  echo "${SCRIPT_DIR}/output/base/$1/nosana-base-$1.qcow2"
}

# Stage 1, skipped when the base for this hash is already built.
build_base() {
  local base_hash="$1"
  shift
  if [ -f "$(base_image_path "$base_hash")" ] && [ "${FORCE_BASE:-0}" != "1" ]; then
    echo "==> base cache HIT (${base_hash}) — skipping stage 1 (docker + nvidia)"
    return 0
  fi
  echo "==> base cache MISS (${base_hash}) — building base (docker + nvidia)…"
  rm -rf "${SCRIPT_DIR}/output/base/${base_hash}"
  packer build -only=base.qemu.nosana -var "base_version=${base_hash}" "$@" .
}

# Stage 2. The .env images come first so a -var in "$@" overrides them.
build_launcher() {
  local base_hash="$1"
  shift
  echo "==> building golden image (launcher layer) from base ${base_hash}"
  packer build -force -only=launcher.qemu.nosana -var "base_image=$(base_image_path "$base_hash")" \
    "${IMAGE_ARGS[@]}" "$@" .
}

main() {
  local base_hash
  cd "$SCRIPT_DIR"
  read_baseline_images
  echo "==> packer init"
  packer init .
  base_hash="$(hash_base)"
  build_base "$base_hash" "$@"
  build_launcher "$base_hash" "$@"
}

main "$@"
