#!/bin/sh
set -eu

ssh_root="${NOSANA_SSH_ROOT:-/nosana-ssh}"
host_keys_dir="${NOSANA_SSH_HOST_KEYS_DIR:-${ssh_root}/host-keys}"

mkdir -p "${ssh_root}/keys" "${ssh_root}/grants" "$host_keys_dir" /run/sshd
chmod 700 "$ssh_root" "${ssh_root}/keys" "${ssh_root}/grants" "$host_keys_dir" 2>/dev/null || true

if [ ! -f "${host_keys_dir}/ssh_host_ed25519_key" ]; then
  ssh-keygen -q -t ed25519 -N '' -f "${host_keys_dir}/ssh_host_ed25519_key"
fi

if [ ! -f "${host_keys_dir}/ssh_host_rsa_key" ]; then
  ssh-keygen -q -t rsa -b 4096 -N '' -f "${host_keys_dir}/ssh_host_rsa_key"
fi

chmod 600 "${host_keys_dir}"/ssh_host_*_key 2>/dev/null || true
chmod 644 "${host_keys_dir}"/ssh_host_*_key.pub 2>/dev/null || true

/usr/local/bin/nosana-sync-users --loop &

exec /usr/sbin/sshd -D -e
