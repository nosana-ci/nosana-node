#!/bin/sh
set -eu

ssh_root="${NOSANA_SSH_ROOT:-/nosana-ssh}"
host_keys_dir="${NOSANA_SSH_HOST_KEYS_DIR:-${ssh_root}/host-keys}"

mkdir -p "${ssh_root}/keys" "$host_keys_dir" /run/sshd
chmod 700 "$ssh_root" "${ssh_root}/keys" "$host_keys_dir" 2>/dev/null || true

if [ ! -f "${host_keys_dir}/ssh_host_ed25519_key" ]; then
  ssh-keygen -q -t ed25519 -N '' -f "${host_keys_dir}/ssh_host_ed25519_key"
fi

if [ ! -f "${host_keys_dir}/ssh_host_rsa_key" ]; then
  ssh-keygen -q -t rsa -b 4096 -N '' -f "${host_keys_dir}/ssh_host_rsa_key"
fi

chmod 600 "${host_keys_dir}"/ssh_host_*_key 2>/dev/null || true
chmod 644 "${host_keys_dir}"/ssh_host_*_key.pub 2>/dev/null || true

# Reserve the gid that owns the mounted runtime socket with a placeholder group
# that no ssh user ever joins. Without this, adduser's automatic gid allocation
# can hand a dynamic ssh user a primary gid that happens to equal the socket's
# gid, silently granting that user direct socket (root-equivalent) access. By
# claiming the gid up front, adduser skips it and only the root-owned
# nosana-attach helper (via sudo) can ever reach the socket.
reserve_socket_gid() {
  for sock in /var/run/docker.sock /run/podman/podman.sock; do
    [ -S "$sock" ] || continue
    gid="$(stat -c '%g' "$sock" 2>/dev/null || echo '')"
    [ -n "$gid" ] || continue
    [ "$gid" = "0" ] && continue
    getent group "$gid" >/dev/null 2>&1 && continue
    groupadd -g "$gid" "nosana-sock-${gid}" >/dev/null 2>&1 \
      || addgroup -g "$gid" "nosana-sock-${gid}" >/dev/null 2>&1 || true
  done
}

reserve_socket_gid

/usr/local/bin/nosana-sync-users --loop &

exec /usr/sbin/sshd -D -e
