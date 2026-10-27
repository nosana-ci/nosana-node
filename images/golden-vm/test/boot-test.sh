#!/usr/bin/env bash
# Boot a built golden image by hand, the way the node boots it for a job, with a
# node-less stub host behind the vsock bridge. See RUNBOOK.md.
#
#   ./boot-test.sh <golden.qcow2>                       # seed.json: inline hello
#   ./boot-test.sh <golden.qcow2> --seed seed-gpu.json -device vfio-pci,host=0000:01:00.0
#
# Writes the job's directory into the guest by cloud-init, as the node does:
# --seed FILE (default test/seed.json) to /var/lib/nosana/host/seed.json and
# --env FILE (default test/runtime.env) to /var/lib/nosana/runtime.env, with
# HOST_VSOCK_PORT added, and JOB_RUNTIME_IMAGE, FRP_SERVER_IMAGE and
# RESOURCE_MANAGER_IMAGE from the repo's .env unless the file sets them.
#
# On the host: stub-host.py serves $WORK/host.sock and
# `socat VSOCK-LISTEN:<port>,fork UNIX-CONNECT:$WORK/host.sock` joins it to the
# guest's bridge; QEMU forwards 127.0.0.1:$API_PORT to the guest's 8080 (the
# runtime's API). The statuses the guest sends are printed here, and the last
# kept in $WORK/status.json.
#
# Anything from the first qemu-style flag (-xxx) onward is passed straight to
# qemu, so add GPU passthrough etc. after the image. May need sudo for /dev/vfio
# and /dev/vhost-vsock. Console login (serial): nosana / nosana. Quit qemu with
# Ctrl-a x. Env: CID (guest vsock CID, default 42), VSOCK_PORT (default 9542),
# API_PORT (default 18080), MEM (MiB, default 8192), CPUS (default 4),
# WORK (default /tmp/golden-vm-test).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
seed="$here/seed.json"
env_in="$here/runtime.env"
golden=""
qemu_args=()

while [ $# -gt 0 ]; do
  case "$1" in
    --seed) seed="$2"; shift 2 ;;
    --env)  env_in="$2"; shift 2 ;;
    --)     shift; qemu_args+=("$@"); break ;;
    -*)     qemu_args+=("$@"); break ;;   # first qemu flag → rest are qemu args
    *)      golden="$1"; shift ;;
  esac
done

[ -n "$golden" ] || { echo "usage: boot-test.sh <golden.qcow2> [--seed FILE] [--env FILE] [qemu args...]" >&2; exit 1; }
[ -f "$seed" ]   || { echo "seed not found: $seed" >&2; exit 1; }
[ -f "$env_in" ] || { echo "env file not found: $env_in" >&2; exit 1; }

cid="${CID:-42}"
vsock_port="${VSOCK_PORT:-9542}"
api_port="${API_PORT:-18080}"
work="${WORK:-/tmp/golden-vm-test}"

rm -rf "$work"
mkdir -p "$work"
pids=()
cleanup() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

# --- the job's directory ----------------------------------------------------
env_value() { sed -n "s/^$1=//p" "$repo_root/.env" | tail -n 1 | sed 's/^"\(.*\)"$/\1/'; }
cp "$env_in" "$work/runtime.env"
for key in JOB_RUNTIME_IMAGE FRP_SERVER_IMAGE RESOURCE_MANAGER_IMAGE; do
  grep -q "^${key}=" "$work/runtime.env" || echo "${key}=$(env_value "$key")" >> "$work/runtime.env"
done
echo "HOST_VSOCK_PORT=${vsock_port}" >> "$work/runtime.env"

echo "==> seed:     $seed"
echo "==> env:      $work/runtime.env"
sed 's/^/      /' "$work/runtime.env"

# --- the stub host behind the bridge ----------------------------------------
python3 "$here/stub-host.py" "$work/host.sock" &
pids+=($!)
for _ in $(seq 1 50); do [ -S "$work/host.sock" ] && break; sleep 0.1; done
socat "VSOCK-LISTEN:${vsock_port},fork" "UNIX-CONNECT:$work/host.sock" &
pids+=($!)

# --- overlay + NoCloud seed ---------------------------------------------------
echo "==> overlay:  throwaway (golden image stays read-only)"
qemu-img create -f qcow2 -F qcow2 -b "$(readlink -f "$golden")" "$work/overlay.qcow2" >/dev/null

printf 'instance-id: nosana-test\nlocal-hostname: nosana-test\n' > "$work/meta-data"
cat > "$work/user-data" <<EOF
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
    content: $(base64 -w0 "$seed")
  - path: /var/lib/nosana/runtime.env
    permissions: '0600'
    encoding: b64
    content: $(base64 -w0 "$work/runtime.env")
EOF
genisoimage -output "$work/seed.iso" -volid cidata -joliet -rock \
  "$work/user-data" "$work/meta-data" >/dev/null 2>&1

echo "==> booting (Ctrl-a x to quit); the runtime's API is on 127.0.0.1:${api_port}"
echo "    the VM powers itself off 10 minutes after the runtime exits"
qemu-system-x86_64 \
  -machine q35,accel=kvm -cpu "${CPU:-host}" -smp "${CPUS:-4}" -m "${MEM:-8192}" \
  -drive file="$work/overlay.qcow2",if=virtio \
  -cdrom "$work/seed.iso" \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:${api_port}-:8080" \
  -device virtio-net-pci,netdev=net0 \
  -device "vhost-vsock-pci,guest-cid=${cid}" \
  -nographic \
  ${qemu_args[@]+"${qemu_args[@]}"}

echo "==> qemu exited; last status: $work/status.json"
