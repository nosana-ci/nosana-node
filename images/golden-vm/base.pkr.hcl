packer {
  required_plugins {
    qemu = {
      source  = "github.com/hashicorp/qemu"
      version = ">= 1.1.0"
    }
  }
}

# Stage 1 of the two-stage build: the BASE image — Ubuntu + docker + the NVIDIA
# driver/toolkit + socat, i.e. everything EXPENSIVE and STABLE, but NOT the
# Nosana launcher. build.sh caches this by a content hash of the base scripts +
# config and only rebuilds it when those change; the launcher stage
# (launcher.pkr.hcl) boots this artifact and layers the cheap launcher on top —
# so a launcher-only change skips docker + the NVIDIA build.
source "qemu" "base" {
  iso_url      = var.source_image_url
  iso_checksum = var.source_image_checksum
  disk_image   = true
  disk_size    = var.disk_size
  format       = "qcow2"

  accelerator = var.accelerator
  cpus        = var.cpus
  memory      = var.memory
  headless    = true

  # NoCloud seed (label cidata): create the build user with a password so Packer
  # can SSH in. The user persists into the base image (and thus into the golden
  # image the launcher stage layers on top).
  cd_label = "cidata"
  cd_content = {
    "meta-data" = "instance-id: nosana-base\nlocal-hostname: nosana-base\n"
    "user-data" = <<-EOF
      #cloud-config
      users:
        - name: ${var.ssh_username}
          groups: [sudo]
          sudo: "ALL=(ALL) NOPASSWD:ALL"
          shell: /bin/bash
          lock_passwd: false
      ssh_pwauth: true
      chpasswd:
        expire: false
        users:
          - name: ${var.ssh_username}
            password: ${var.ssh_password}
            type: text
      EOF
  }

  communicator     = "ssh"
  ssh_username     = var.ssh_username
  ssh_password     = var.ssh_password
  ssh_timeout      = "30m"
  shutdown_command = "sudo shutdown -P now"

  # Output is keyed by the base content hash (build.sh passes base_version), so
  # distinct base configs cache side by side and never collide on the dir.
  vm_name          = "nosana-base-${var.base_version}.qcow2"
  output_directory = "${var.output_directory}/base/${var.base_version}"
}

build {
  name    = "base"
  sources = ["source.qemu.base"]

  # The expensive, stable layer only — NO launcher. `sudo env {{ .Vars }}` injects
  # the vars as root (plain `sudo -E` is refused by Ubuntu's env_reset policy).
  provisioner "shell" {
    execute_command = "chmod +x {{ .Path }}; sudo env {{ .Vars }} {{ .Path }}"
    environment_vars = [
      "DEBIAN_FRONTEND=noninteractive",
      "INSTALL_NVIDIA=${var.install_nvidia}",
      "NVIDIA_DRIVER_BRANCH=${var.nvidia_driver_branch}",
    ]
    scripts = [
      "scripts/00-base.sh",
      "scripts/10-docker.sh",
      "scripts/20-nvidia.sh",
    ]
  }
}
