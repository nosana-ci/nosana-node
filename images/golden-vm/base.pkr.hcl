# Stage 1 of the two-stage build: the BASE image — Ubuntu + docker + the NVIDIA
# driver/toolkit + socat, i.e. everything EXPENSIVE and STABLE, but NOT the
# Nosana launcher. build.sh caches this by a content hash of the base scripts +
# config and only rebuilds it when those change; the launcher stage
# (launcher.pkr.hcl) boots this artifact and layers the cheap launcher on top —
# so a launcher-only change skips docker + the NVIDIA build.
build {
  name = "base"

  source "source.qemu.nosana" {
    iso_url      = var.source_image_url
    iso_checksum = var.source_image_checksum

    cd_content = {
      "meta-data" = "instance-id: nosana-base\nlocal-hostname: nosana-base\n"
      "user-data" = local.cloud_config
    }

    # Output is keyed by the base content hash (build.sh passes base_version), so
    # distinct base configs cache side by side and never collide on the dir.
    vm_name          = "nosana-base-${var.base_version}.qcow2"
    output_directory = "${var.output_directory}/base/${var.base_version}"
  }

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
