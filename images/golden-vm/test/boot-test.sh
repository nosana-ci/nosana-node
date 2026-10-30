#!/usr/bin/env bash
# Boot a built golden image by hand as a --vm node boots it for a job, with a
# node-less stub host behind the vsock bridge. See RUNBOOK.md.
#
# Usage: ./boot-test.sh <golden.qcow2> [--seed FILE] [--env FILE] [qemu args...]
#   --seed FILE  written to the guest's /var/lib/nosana/host/seed.json (default seed.json)
#   --env FILE   written to the guest's /var/lib/nosana/runtime.env (default runtime.env),
#                with HOST_VSOCK_PORT added, and JOB_RUNTIME_IMAGE, FRP_SERVER_IMAGE and
#                RESOURCE_MANAGER_IMAGE from the repo's .env unless the file sets them
#   Everything from the first other flag (-xxx), or after --, goes to qemu.
# Env: CID (guest vsock CID, 42), VSOCK_PORT (9542), API_PORT (host port forwarded to
#      the guest's 8080, 18080), MEM (MiB, 8192), CPUS (4), CPU (host),
#      WORK (/tmp/golden-vm-test, emptied first).
# Output: the serial console and the stub's lines here, the last status in
# $WORK/status.json. May need root for /dev/vfio and /dev/vhost-vsock.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
CID="${CID:-42}"
VSOCK_PORT="${VSOCK_PORT:-9542}"
API_PORT="${API_PORT:-18080}"
WORK="${WORK:-/tmp/golden-vm-test}"
MEM_MIB="${MEM:-8192}"
CPUS="${CPUS:-4}"
CPU="${CPU:-host}"

SEED="$SCRIPT_DIR/seed.json"
ENV_IN="$SCRIPT_DIR/runtime.env"
GOLDEN=""
QEMU_ARGS=()
PIDS=()

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --seed)
        SEED="$2"
        shift 2
        ;;
      --env)
        ENV_IN="$2"
        shift 2
        ;;
      --)
        shift
        QEMU_ARGS+=("$@")
        break
        ;;
      -*)
        QEMU_ARGS+=("$@")
        break
        ;;
      *)
        GOLDEN="$1"
        shift
        ;;
    esac
  done
}

check_inputs() {
  [ -n "$GOLDEN" ] || {
    echo "usage: boot-test.sh <golden.qcow2> [--seed FILE] [--env FILE] [qemu args...]" >&2
    exit 1
  }
  [ -f "$SEED" ] || {
    echo "seed not found: $SEED" >&2
    exit 1
  }
  [ -f "$ENV_IN" ] || {
    echo "env file not found: $ENV_IN" >&2
    exit 1
  }
}

stop_background() {
  local pid
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do kill "$pid" 2>/dev/null || true; done
}

# A value from the repo's .env, its surrounding quotes dropped.
env_value() { sed -n "s/^$1=//p" "$REPO_ROOT/.env" | tail -n 1 | sed 's/^"\(.*\)"$/\1/'; }

write_runtime_env() {
  local key
  cp "$ENV_IN" "$WORK/runtime.env"
  for key in JOB_RUNTIME_IMAGE FRP_SERVER_IMAGE RESOURCE_MANAGER_IMAGE; do
    grep -q "^${key}=" "$WORK/runtime.env" || echo "${key}=$(env_value "$key")" >>"$WORK/runtime.env"
  done
  echo "HOST_VSOCK_PORT=${VSOCK_PORT}" >>"$WORK/runtime.env"
  echo "==> seed:     $SEED"
  echo "==> env:      $WORK/runtime.env"
  sed 's/^/      /' "$WORK/runtime.env"
}

# The node's end of the bridge: the stub serving host.sock, joined to the guest's
# vsock connections.
start_stub_host() {
  local _
  python3 "$SCRIPT_DIR/stub-host.py" "$WORK/host.sock" &
  PIDS+=($!)
  for _ in $(seq 1 50); do
    [ -S "$WORK/host.sock" ] && break
    sleep 0.1
  done
  socat "VSOCK-LISTEN:${VSOCK_PORT},fork" "UNIX-CONNECT:$WORK/host.sock" &
  PIDS+=($!)
}

make_overlay() {
  echo "==> overlay:  throwaway (golden image stays read-only)"
  qemu-img create -f qcow2 -F qcow2 -b "$(readlink -f "$GOLDEN")" "$WORK/overlay.qcow2" >/dev/null
}

# The NoCloud seed ISO: the console login nosana/nosana, and the job's directory
# written as the node's cloud-init writes it.
write_nocloud_seed() {
  printf 'instance-id: nosana-test\nlocal-hostname: nosana-test\n' >"$WORK/meta-data"
  cat >"$WORK/user-data" <<USERDATA
#cloud-config
ssh_pwauth: true
chpasswd:
  expire: false
  users:
    - name: nosana
      password: nosana
      type: text
write_files:
  - path: /var/lib/nosana/host/seed.json
    permissions: '0600'
    encoding: b64
    content: $(base64 -w0 "$SEED")
  - path: /var/lib/nosana/runtime.env
    permissions: '0600'
    encoding: b64
    content: $(base64 -w0 "$WORK/runtime.env")
USERDATA
  genisoimage -output "$WORK/seed.iso" -volid cidata -joliet -rock \
    "$WORK/user-data" "$WORK/meta-data" >/dev/null 2>&1
}

boot_vm() {
  echo "==> booting (Ctrl-a x to quit); the runtime's API is on 127.0.0.1:${API_PORT}"
  echo "    the VM powers itself off 10 minutes after the runtime exits"
  qemu-system-x86_64 \
    -machine q35,accel=kvm -cpu "$CPU" -smp "$CPUS" -m "$MEM_MIB" \
    -drive file="$WORK/overlay.qcow2",if=virtio \
    -cdrom "$WORK/seed.iso" \
    -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:${API_PORT}-:8080" \
    -device virtio-net-pci,netdev=net0 \
    -device "vhost-vsock-pci,guest-cid=${CID}" \
    -nographic \
    ${QEMU_ARGS[@]+"${QEMU_ARGS[@]}"}
}

main() {
  parse_args "$@"
  check_inputs
  rm -rf "$WORK"
  mkdir -p "$WORK"
  trap stop_background EXIT
  write_runtime_env
  start_stub_host
  make_overlay
  write_nocloud_seed
  boot_vm
  echo "==> qemu exited; last status: $WORK/status.json"
}

main "$@"
