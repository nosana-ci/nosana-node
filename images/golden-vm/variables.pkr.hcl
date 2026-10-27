variable "source_image_url" {
  type        = string
  default     = "https://cloud-images.ubuntu.com/releases/noble/release-20260615/ubuntu-24.04-server-cloudimg-amd64.img"
  description = <<-EOT
    Base Ubuntu cloud image, PINNED to a dated point release (NOT `current/`, which
    is republished ~daily) so the base build is reproducible. 24.04 (noble) ships a
    6.8 kernel + modern toolchain, needed so the latest NVIDIA open driver's DKMS
    module compiles — 22.04's 5.15 kernel is too old for current drivers.
    Bump this in lockstep with `source_image_checksum`; both live in this file and
    are hashed into the base cache key (build.sh), so a re-pin busts the cached base.
    Dated release dirs eventually age out of the mirror — re-pin to a newer release
    (or self-mirror the artifact) when this 404s.
  EOT
}

variable "source_image_checksum" {
  type        = string
  default     = "sha256:5fa5b05e5ec239858c4531485d6023b0896448c2df7c63b34f8dae6ea6051a44"
  description = <<-EOT
    Literal SHA-256 of the pinned base image (from the release's SHA256SUMS), so the
    download is verified byte-for-byte and the build is reproducible. This replaces
    the old `file:…/current/SHA256SUMS` form, whose digest tracked whatever `current/`
    happened to point at. MUST match `source_image_url`; both are folded into the
    base cache key, so bumping the pin here rebuilds the base.
  EOT
}

variable "disk_size" {
  type        = string
  default     = "20G"
  description = "Virtual disk size of the golden image (grown from the base cloud image)."
}

variable "accelerator" {
  type        = string
  default     = "kvm"
  description = "QEMU accelerator for the build host. Use 'tcg' on a non-KVM box (slow)."
}

variable "cpus" {
  type    = number
  default = 4
}

variable "memory" {
  type    = number
  default = 4096
}

variable "ssh_username" {
  type        = string
  default     = "nosana"
  description = "Build-time user cloud-init creates so Packer can SSH in to provision."
}

variable "ssh_password" {
  type        = string
  default     = "nosana"
  description = "Build-time password for the provisioning user (qemu builder has no temp-keypair, so Packer authenticates with this). Also the console login of the produced image."
  sensitive   = true
}

variable "output_directory" {
  type    = string
  default = "output"
}

variable "image_version" {
  type        = string
  default     = "dev"
  description = "Tag for the produced image dir/name (e.g. a git short sha in CI)."
}

variable "install_nvidia" {
  type        = bool
  default     = true
  description = "Set false for a CPU-only golden image (skips the nvidia driver + toolkit)."
}

variable "nvidia_driver_branch" {
  type        = string
  default     = "580"
  description = <<-EOT
    NVIDIA driver branch — installs `nvidia-open-<branch>` from NVIDIA's CUDA apt
    repo (open kernel modules). Default 580 = the CUDA 13.0 *production* branch
    (stable/validated). Empty = absolute latest, but the current "new feature
    branch" (610) fails its DKMS build, so we pin the production branch instead.
    The driver sets the MAX CUDA version a job can use; the CUDA toolkit itself
    lives in each job's container image, not in this golden image. Open modules
    cover Turing+ consumer and all datacenter (required on Hopper/Blackwell);
    pre-Turing (Pascal/older) need the proprietary `cuda-drivers-<branch>` instead.
  EOT
}

variable "base_version" {
  type        = string
  default     = "dev"
  description = "Tag for the stage-1 base image dir/name. build.sh sets this to the base content hash so cached bases coexist; only used by the `base` build."
}

variable "base_image" {
  type        = string
  default     = "output/base/placeholder.qcow2"
  description = <<-EOT
    Path to the stage-1 base qcow2 the launcher build boots. Set by build.sh to
    the cached base for the current base hash. The default is an inert
    placeholder so the `base` build (which never reads it) still parses; the
    real value is always injected via -var for the launcher build.
  EOT
}
