# Stage 2 of the two-stage build: layer the Nosana launcher on top of the cached
# BASE image (base.pkr.hcl). Boots the base qcow2 (var.base_image, set by
# build.sh), drops in the systemd units and the launcher script, pre-pulls the
# baseline images into the guest's docker, then de-identifies — producing the
# final golden image. No Node.js and no repo in the image: the job runtime is
# the nosana/job-runtime image, pulled at boot from the tag the node names.

# Declared here, not in variables.pkr.hcl, so they stay out of the base cache
# key (build.sh hashes variables.pkr.hcl). build.sh sets all three from the
# repo's .env; the empty defaults only let the base build parse.
variable "job_runtime_image" {
  type        = string
  default     = ""
  description = "Baseline nosana/job-runtime tag pre-pulled for the layer cache (.env JOB_RUNTIME_IMAGE). The tag a VM runs comes from the node at boot."
}

variable "frp_image" {
  type        = string
  default     = ""
  description = "frpc image pre-pulled for the layer cache (.env FRP_SERVER_IMAGE)."
}

variable "resource_manager_image" {
  type        = string
  default     = ""
  description = "resource-manager image pre-pulled for the layer cache (.env RESOURCE_MANAGER_IMAGE)."
}

source "qemu" "launcher" {
  # Boot the cached base image instead of the Ubuntu cloud image. iso_checksum
  # is "none" because the base is a local build artifact, not a pinned download.
  iso_url      = var.base_image
  iso_checksum = "none"
  disk_image   = true
  disk_size    = var.disk_size
  format       = "qcow2"

  accelerator = var.accelerator
  cpus        = var.cpus
  memory      = var.memory
  headless    = true

  # Re-seed the build user (idempotent — it already exists in the base). The same
  # credential is the console login of the produced golden image.
  cd_label = "cidata"
  cd_content = {
    "meta-data" = "instance-id: nosana-golden\nlocal-hostname: nosana-golden\n"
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

  vm_name          = "nosana-golden-${var.image_version}.qcow2"
  output_directory = "${var.output_directory}/${var.image_version}"
}

build {
  name    = "launcher"
  sources = ["source.qemu.launcher"]

  # Everything in files/ lands in /tmp; 30-nosana-launcher.sh installs it.
  provisioner "file" {
    sources = [
      "files/nosana-host-bridge.service",
      "files/nosana-job-runtime.service",
      "files/nosana-job-runtime",
      "files/nosana-nvidia-runtime.service",
      "files/nosana-containers.slice",
      "files/nosana-container-memory",
      "files/nosana-container-memory.service",
    ]
    destination = "/tmp/"
  }

  # The cheap launcher layer (units + baseline pulls), then de-identify/shrink
  # for the final image.
  provisioner "shell" {
    execute_command = "chmod +x {{ .Path }}; sudo env {{ .Vars }} {{ .Path }}"
    environment_vars = [
      "DEBIAN_FRONTEND=noninteractive",
      "JOB_RUNTIME_IMAGE=${var.job_runtime_image}",
      "FRP_SERVER_IMAGE=${var.frp_image}",
      "RESOURCE_MANAGER_IMAGE=${var.resource_manager_image}",
    ]
    scripts = [
      "scripts/30-nosana-launcher.sh",
      "scripts/99-cleanup.sh",
    ]
  }
}
