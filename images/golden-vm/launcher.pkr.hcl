# Stage 2: the golden image. Boots the cached base (var.base_image), installs
# files/ with scripts/30-nosana-launcher.sh, pre-pulls the baseline images, then
# de-identifies with scripts/99-cleanup.sh.

# Declared here, not in variables.pkr.hcl, to stay out of the base cache key.
# build.sh sets them from the repo's .env; the empty defaults let the base build
# parse.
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

build {
  name = "launcher"

  source "source.qemu.nosana" {
    # The base is a local build artifact, not a pinned download: no checksum.
    iso_url      = var.base_image
    iso_checksum = "none"

    # A new instance to cloud-init, so the build user is seeded again.
    cd_content = {
      "meta-data" = "instance-id: nosana-golden\nlocal-hostname: nosana-golden\n"
      "user-data" = local.cloud_config
    }

    vm_name          = "nosana-golden-${var.image_version}.qcow2"
    output_directory = "${var.output_directory}/${var.image_version}"
  }

  # Lands in /tmp, where 30-nosana-launcher.sh installs it from.
  provisioner "file" {
    sources = [
      "files/nosana-host-bridge.service",
      "files/nosana-job-runtime.service",
      "files/nosana-job-runtime",
      "files/nosana-nvidia-runtime.service",
      "files/nosana-cc-ready.service",
      "files/nosana-containers.slice",
      "files/nosana-container-memory",
      "files/nosana-container-memory.service",
    ]
    destination = "/tmp/"
  }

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
