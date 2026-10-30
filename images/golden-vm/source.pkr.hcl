packer {
  required_plugins {
    qemu = {
      source  = "github.com/hashicorp/qemu"
      version = ">= 1.1.0"
    }
  }
}

# The one QEMU build VM both stages run in (base.pkr.hcl, launcher.pkr.hcl):
# what they boot and produce is set per build, the rest is the same.
locals {
  # NoCloud user-data (label cidata): the build user with a password, so Packer
  # can SSH in. The user persists into the base image, and so into the golden
  # image the launcher stage layers on top, where it is the console login.
  # The launcher stage re-seeds it, which is idempotent.
  cloud_config = <<-EOF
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

# Each build sets iso_url, iso_checksum, cd_content (its meta-data, this
# user-data), vm_name and output_directory.
source "qemu" "nosana" {
  disk_image = true
  disk_size  = var.disk_size
  format     = "qcow2"

  accelerator = var.accelerator
  cpus        = var.cpus
  memory      = var.memory
  headless    = true

  cd_label = "cidata"

  communicator     = "ssh"
  ssh_username     = var.ssh_username
  ssh_password     = var.ssh_password
  ssh_timeout      = "30m"
  shutdown_command = "sudo shutdown -P now"
}
