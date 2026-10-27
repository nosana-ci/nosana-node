# Golden image boot test (KVM host, by hand)

Proves a built golden image runs a job the way a `--vm` node will boot it,
without a node: a hand-written job directory goes in by cloud-init, and a stub
host answers the job's `host.sock` through the vsock bridge. Run it after every
`build.sh`, before `publish.sh`.

What it shows:

1. the launcher pulls `JOB_RUNTIME_IMAGE` and starts `job-runtime-<job>`;
2. the runtime's `PUT /status` calls reach the host through the bridge;
3. on a GPU box, `nvidia-smi` runs in the job's container (and the power cap,
   if set, is applied before);
4. the last status carries `result` (an inline run's `result.state`);
5. the VM powers itself off 10 minutes after the runtime exits.

## Host prerequisites

```sh
sudo apt-get install -y qemu-system-x86 qemu-utils genisoimage socat python3
sudo modprobe vhost_vsock          # /dev/vhost-vsock, for the guest's vsock
```

- `/dev/kvm` and `/dev/vhost-vsock` usable by you (or run as root).
- For a GPU: the card bound to `vfio-pci` on the host (`lspci -nnk -d 10de:`
  shows `Kernel driver in use: vfio-pci`), `ulimit -l unlimited` (passthrough
  pins all guest RAM), `/dev/vfio/*` usable.
- A built image, e.g. `images/golden-vm/output/dev/nosana-golden-dev.qcow2`.

## The pieces

| File | What |
|---|---|
| `seed.json` | an inline run (`inline.definition`): one container op, `ubuntu` echoing a line |
| `seed-gpu.json` | the same with `"gpu": true`, running `nvidia-smi` |
| `runtime.env` | the sidecar's environment, `JOB_KIND=inline`. `boot-test.sh` adds `HOST_VSOCK_PORT`, and `JOB_RUNTIME_IMAGE`, `FRP_SERVER_IMAGE`, `RESOURCE_MANAGER_IMAGE` from the repo's `.env` unless set here. Add `GPU_POWER_LIMIT=<watts>` to test the cap |
| `stub-host.py` | the node's end of `host.sock`, node-less: `GET /stop` hangs (the job is never stopped), `PUT /status` is printed and kept as `status.json`, `GET /sign-auth` answers 501 (an inline run never asks) |
| `boot-test.sh` | starts the stub and `socat VSOCK-LISTEN:<port>,fork UNIX-CONNECT:<work>/host.sock`, builds the NoCloud seed, boots a throwaway overlay of the image with a vsock device and `hostfwd` 127.0.0.1:18080 → guest 8080 |

An inline run is the easiest test: no chain, no IPFS, no poster, no wallet. An
onchain seed needs a real job and a host that signs, which is the node's job
(Phase 4's devnet run).

## Run it

CPU (any KVM box):

```sh
cd images/golden-vm/test
./boot-test.sh ../output/dev/nosana-golden-dev.qcow2
```

GPU (append qemu args after the image; one card, SeaBIOS is fine):

```sh
./boot-test.sh ../output/dev/nosana-golden-dev.qcow2 --seed seed-gpu.json \
  -device vfio-pci,host=0000:01:00.0
```

The serial console and the stub's lines share the terminal. Log in on the
console as `nosana` / `nosana` to look around; `Ctrl-a x` quits QEMU.
Env knobs: `CID` (default 42), `VSOCK_PORT` (9542), `API_PORT` (18080), `MEM`
(MiB, 8192), `CPUS` (4), `WORK` (`/tmp/golden-vm-test`).

## What to look for

1. **Units started** (console, or `journalctl -u nosana-host-bridge -u nosana-job-runtime`):
   `systemctl status nosana-host-bridge` is active and `ls -l
   /var/lib/nosana/host/host.sock` shows the socket, mode `srw-rw-rw-`.
2. **Memory budget**: `nosana-container-memory` logged `Containers share <n>
   bytes of <m> bytes RAM`; `docker info --format '{{.CgroupDriver}}'` is
   `systemd` and `systemctl status nosana-containers.slice` lists the containers.
3. **The pull**: `nosana-job-runtime: ...` then `docker pull` output for
   `JOB_RUNTIME_IMAGE`, mostly `Already exists` layers when the tag is the
   baseline baked in. Then `nosana-job-runtime: starting job-runtime-golden-vm-test`.
4. **Statuses arrive** on the host, from the stub:
   `PUT /status: phase=running status=running ops=[hello=running/None] ...`
   about once a second while the op runs.
5. **GPU** (with `seed-gpu.json`): before the start, `nosana-job-runtime: GPU 0
   capped at ... W` if `GPU_POWER_LIMIT` is set (a card that refuses logs
   `refused a cap` and the job runs anyway); the job's container prints the
   `nvidia-smi` table on the console's runtime log; in the guest
   `docker inspect job-runtime-golden-vm-test --format '{{.HostConfig.DeviceRequests}}'`
   shows the GPU request.
6. **Final status**: `FINAL STATUS, result:` with `state` (the flow state:
   `status: success`, the op's `exitCode: 0`, its logs) on the host;
   `$WORK/status.json` holds it. The console shows
   `job-runtime-golden-vm-test exited with code 0` and
   `powering the VM off in 600s unless the host powers it down first`.
7. **The API forward** is not checkable here: an inline run serves no job API.
   With an onchain job (Phase 4), `curl -s http://127.0.0.1:<API_PORT>/` from
   the host answers the job address.
8. **Self-powerdown**: 10 minutes after the exit the guest runs `systemctl
   poweroff`, QEMU exits and `boot-test.sh` prints `qemu exited`. To check the
   host path instead, send the powerdown yourself within the 10 minutes (QEMU
   monitor `Ctrl-a c`, then `system_powerdown`): the guest shuts down at once,
   without waiting out the grace.

## When it doesn't

- **No `nosana-job-runtime` output at all**: the units are gated on
  `/var/lib/nosana/host/seed.json`. Check cloud-init wrote it
  (`sudo cloud-init status --long`, `ls /var/lib/nosana/host`), then
  `systemctl status nosana-job-runtime` for `ConditionPathExists` skipped.
- **No statuses on the host**: in the guest, `journalctl -u nosana-host-bridge`
  (socat's `VSOCK-CONNECT` failing means nothing listens on the host port: is
  the host `socat` up, `vhost_vsock` loaded, `HOST_VSOCK_PORT` right in
  `/var/lib/nosana/runtime.env`?). `curl --unix-socket /var/lib/nosana/host/host.sock
  http://x/sign-auth` from the guest should answer the stub's 501.
- **Pull fails**: the guest's network is QEMU user-net (NAT through the host):
  `docker pull hello-world` in the guest; DNS is QEMU's at `10.0.2.3`.
- **`--gpus` error / no GPU in the container**: `nvidia-smi` in the guest; if
  it fails, the card isn't passed through or the driver didn't load
  (`dmesg | grep -i nvrm`). `systemctl status nosana-nvidia-runtime` should be
  active and `/etc/docker/daemon.json` should name `nvidia` the default runtime.
