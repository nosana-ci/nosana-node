#!/bin/sh
set -eu

mkdir -p /nosana-ssh/keys /run/sshd
chmod 700 /nosana-ssh /nosana-ssh/keys 2>/dev/null || true
ssh-keygen -A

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
