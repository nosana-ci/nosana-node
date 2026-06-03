#!/bin/sh
set -eu

mkdir -p /nosana-ssh/keys /run/sshd
chmod 700 /nosana-ssh /nosana-ssh/keys 2>/dev/null || true
ssh-keygen -A

/usr/local/bin/nosana-sync-users --loop &

exec /usr/sbin/sshd -D -e
