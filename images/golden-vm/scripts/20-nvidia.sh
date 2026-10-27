#!/usr/bin/env bash
# NVIDIA guest driver + container toolkit.
#
# The GPU is handed to the guest by VFIO passthrough, but that passes the
# *hardware* PCI device, not the *driver*. The driver is software in the guest
# (it does not travel with the card), so it must be baked in here. Full-card
# passthrough → the standard driver, exactly as on bare metal.
#
# What "CUDA <n>" means here: the DRIVER sets the *maximum* CUDA version the box
# can run (that's the "CUDA Version" nvidia-smi prints). The CUDA *toolkit* itself
# ships in each job's container image (e.g. nvidia/cuda:13.0-...), NOT in this
# golden image — the container toolkit below injects the driver into it. CUDA 13
# needs driver R580+.
#
# Installed from NVIDIA's CUDA apt repo (newer than Ubuntu's) using the OPEN
# kernel modules: they support Turing+ consumer cards and are REQUIRED for
# Hopper/Blackwell datacenter GPUs (but not pre-Turing Pascal/older).
set -euo pipefail

if [ "${INSTALL_NVIDIA:-true}" != "true" ]; then
  echo "INSTALL_NVIDIA=${INSTALL_NVIDIA:-} -> skipping nvidia driver + toolkit"
  exit 0
fi

# --- NVIDIA CUDA apt repo (latest, CUDA 13-capable drivers) ---
# Track the base distro automatically: 24.04 -> ubuntu2404, 22.04 -> ubuntu2204.
. /etc/os-release
cuda_distro="ubuntu${VERSION_ID//.}"
curl -fsSL "https://developer.download.nvidia.com/compute/cuda/repos/${cuda_distro}/x86_64/cuda-keyring_1.1-1_all.deb" \
  -o /tmp/cuda-keyring.deb
dpkg -i /tmp/cuda-keyring.deb
rm -f /tmp/cuda-keyring.deb
apt-get update

# --- Build toolchain + kernel headers (DKMS compiles the module against them) ---
apt-get install -y --no-install-recommends \
  build-essential \
  "linux-headers-$(uname -r)"

# --- Driver (open modules, full userspace incl. nvidia-smi), DKMS-built ---
# Default branch 580 = CUDA 13.0 production; empty = latest. Pin via
# -var nvidia_driver_branch=<n> -> nvidia-open-<n>.
driver_pkg="nvidia-open"
[ -n "${NVIDIA_DRIVER_BRANCH:-}" ] && driver_pkg="nvidia-open-${NVIDIA_DRIVER_BRANCH}"
if ! apt-get install -y --no-install-recommends "$driver_pkg"; then
  echo "=== nvidia driver install failed — dumping DKMS make.log(s) ==="
  for f in /var/lib/dkms/nvidia/*/build/make.log; do
    [ -f "$f" ] && { echo "--- $f ---"; tail -n 120 "$f"; }
  done
  exit 1
fi

# --- Container toolkit (lets in-guest dockerd inject the GPU into job containers) ---
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
  | gpg --dearmor -o /etc/apt/keyrings/nvidia-container-toolkit.gpg
curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/etc/apt/keyrings/nvidia-container-toolkit.gpg] https://#g' \
  > /etc/apt/sources.list.d/nvidia-container-toolkit.list

apt-get update
apt-get install -y --no-install-recommends nvidia-container-toolkit

# Wire the toolkit into docker (writes the nvidia runtime into daemon.json).
nvidia-ctk runtime configure --runtime=docker
