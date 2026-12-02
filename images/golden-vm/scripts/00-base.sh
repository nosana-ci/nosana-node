#!/usr/bin/env bash
# Base build, stage 1: the base packages (socat is the guest end of the host.sock
# bridge), the SEV-SNP guest driver, the apt keyring directory the later scripts
# use, and no automatic upgrades.
set -euo pipefail

# A job VM is booted from this image, runs one job and is thrown away. The cloud
# image's apt timers would install the security updates released since the build
# at 06:00 UTC (plus up to an hour), and needrestart would then restart the
# guest's network and containerd under the running job: every job that crosses
# that hour would end. Updates reach a VM only with a rebuilt image (README,
# "Security updates").
disable_automatic_upgrades() {
  systemctl mask \
    apt-daily.timer apt-daily.service \
    apt-daily-upgrade.timer apt-daily-upgrade.service
}

install_packages() {
  apt-get update
  apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    jq \
    socat
}

# /dev/sev-guest, through which a confidential (SEV-SNP) guest asks for its
# attestation report. The cloud image's kernel builds sev-guest as a module but
# ships it in linux-modules-extra, which the image leaves out; pinned to the
# running kernel so no other kernel comes with it. On a guest that is not
# confidential the module finds no device and is not loaded: systemd-modules-load
# logs "No such device" and carries on.
install_sev_guest_driver() {
  apt-get install -y --no-install-recommends "linux-modules-extra-$(uname -r)"
  printf 'sev-guest\n' >/etc/modules-load.d/nosana-sev-guest.conf
}

main() {
  # apt must not race the cloud image's first-boot setup.
  cloud-init status --wait || true
  disable_automatic_upgrades
  install_packages
  install_sev_guest_driver
  install -d -m 0755 /etc/apt/keyrings
}

main "$@"
