# Stage 1: the base image. Ubuntu, docker, the NVIDIA driver and toolkit, socat:
# the slow, stable part, which build.sh caches (README, "Two-stage build").
build {
  name = "base"

  source "source.qemu.nosana" {
    iso_url      = var.source_image_url
    iso_checksum = var.source_image_checksum

    cd_content = {
      "meta-data" = "instance-id: nosana-base\nlocal-hostname: nosana-base\n"
      "user-data" = local.cloud_config
    }

    # Keyed by the base hash (build.sh passes base_version), so cached bases
    # coexist.
    vm_name          = "nosana-base-${var.base_version}.qcow2"
    output_directory = "${var.output_directory}/base/${var.base_version}"
  }

  # `sudo env {{ .Vars }}` passes the vars to root: Ubuntu's env_reset refuses
  # `sudo -E`.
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
