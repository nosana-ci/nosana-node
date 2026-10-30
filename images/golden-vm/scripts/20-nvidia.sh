#!/usr/bin/env bash
# Base build, stage 1: the NVIDIA guest driver and container toolkit, from
# NVIDIA's apt repos. VFIO passes the card through, not its driver, so the driver
# is baked in here (README, "Why the NVIDIA driver is baked in").
# Env: INSTALL_NVIDIA (true; anything else skips this script),
#      NVIDIA_DRIVER_BRANCH (installs nvidia-open-<branch>; empty = latest).
set -euo pipefail

# NVIDIA's CUDA repo, which has newer drivers than Ubuntu's, for this release
# (24.04 -> ubuntu2404).
add_cuda_repo() {
  local cuda_distro
  # shellcheck source=/dev/null
  . /etc/os-release
  cuda_distro="ubuntu${VERSION_ID//./}"
  curl -fsSL "https://developer.download.nvidia.com/compute/cuda/repos/${cuda_distro}/x86_64/cuda-keyring_1.1-1_all.deb" \
    -o /tmp/cuda-keyring.deb
  dpkg -i /tmp/cuda-keyring.deb
  rm -f /tmp/cuda-keyring.deb
  apt-get update
}

# DKMS builds the kernel module against these.
install_build_deps() {
  apt-get install -y --no-install-recommends \
    build-essential \
    "linux-headers-$(uname -r)"
}

# The open kernel modules, with the full userspace (nvidia-smi). On a failed DKMS
# build, prints its make.log before failing.
install_driver() {
  local driver_pkg="nvidia-open" f
  if [ -n "${NVIDIA_DRIVER_BRANCH:-}" ]; then driver_pkg="nvidia-open-${NVIDIA_DRIVER_BRANCH}"; fi
  if apt-get install -y --no-install-recommends "$driver_pkg"; then return 0; fi
  echo "=== nvidia driver install failed — dumping DKMS make.log(s) ==="
  for f in /var/lib/dkms/nvidia/*/build/make.log; do
    [ -f "$f" ] && {
      echo "--- $f ---"
      tail -n 120 "$f"
    }
  done
  exit 1
}

# The container toolkit, registered with docker as a runtime (in daemon.json);
# nosana-nvidia-runtime.service makes it the default at boot.
install_container_toolkit() {
  curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
    | gpg --dearmor -o /etc/apt/keyrings/nvidia-container-toolkit.gpg
  curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
    | sed 's#deb https://#deb [signed-by=/etc/apt/keyrings/nvidia-container-toolkit.gpg] https://#g' \
      >/etc/apt/sources.list.d/nvidia-container-toolkit.list
  apt-get update
  apt-get install -y --no-install-recommends nvidia-container-toolkit
  nvidia-ctk runtime configure --runtime=docker
}

main() {
  if [ "${INSTALL_NVIDIA:-true}" != "true" ]; then
    echo "INSTALL_NVIDIA=${INSTALL_NVIDIA:-} -> skipping nvidia driver + toolkit"
    exit 0
  fi
  add_cuda_repo
  install_build_deps
  install_driver
  install_container_toolkit
}

main "$@"
