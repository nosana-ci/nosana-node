# The build's variables. build.sh hashes this file into the base cache key, so a
# change here rebuilds the base (README, "Two-stage build").

variable "source_image_url" {
  type        = string
  default     = "https://cloud-images.ubuntu.com/releases/noble/release-20260615/ubuntu-24.04-server-cloudimg-amd64.img"
  description = "Ubuntu 24.04 cloud image the base is built from, pinned to a dated release (README, \"Pinned base image\"). Change it with source_image_checksum."
}

variable "source_image_checksum" {
  type        = string
  default     = "sha256:5fa5b05e5ec239858c4531485d6023b0896448c2df7c63b34f8dae6ea6051a44"
  description = "sha256:<digest> of source_image_url, from its release's SHA256SUMS; the download is verified against it."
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
  description = "Build-time password Packer authenticates with (the qemu builder has no temporary keypair). Also the console login of the produced image."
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
  description = "NVIDIA driver branch: installs nvidia-open-<branch> from NVIDIA's CUDA repo; empty installs the latest (README, \"NVIDIA driver\")."
}

variable "base_version" {
  type        = string
  default     = "dev"
  description = "Tag for the stage-1 base image dir/name; build.sh sets it to the base content hash. Used only by the base build."
}

variable "base_image" {
  type        = string
  default     = "output/base/placeholder.qcow2"
  description = "The stage-1 base qcow2 the launcher build boots; build.sh sets it. The default only lets the base build parse."
}
