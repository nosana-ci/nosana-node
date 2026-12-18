# Nosana golden VM image

The disk (`qcow2`) a `--vm` node boots for each job: a **base** (Ubuntu 24.04,
Docker, the NVIDIA driver, socat) and a small **launcher**, with nothing of the job
runtime in it: no Node.js, no copy of this repo. Built with Packer on the Ubuntu
cloud image, so it is a real bootable disk with its kernel, bootloader and
cloud-init. Design: [`docs/vm-runtime-plan.md`](../../docs/vm-runtime-plan.md).

## How a job uses it

1. The node boots the image; its cloud-init
   (`packages/vm-orchestrator/src/buildCloudInit.ts`) writes the job's seed to
   `/var/lib/nosana/host/seed.json` and the sidecar's environment to
   `/var/lib/nosana/runtime.env`.
2. `nosana-host-bridge.service` serves the job's `host.sock`, bridged over vsock
   to the node.
3. `nosana-job-runtime.service`, the launcher, pulls the `nosana/job-runtime` tag
   `runtime.env` names and runs it as a container: the sidecar a container node
   runs beside itself ([`docs/job-runtime-sidecar.md`](../../docs/job-runtime-sidecar.md)),
   which runs the job's containers in the guest's docker.
4. When the sidecar exits, the guest powers itself off (the node, holding the final
   status, powers it down too).

Both units are gated on `seed.json` (`ConditionPathExists`): booted without one,
the image is a plain box (console login `nosana` / `nosana`).

The runtime is pulled at boot because it changes far more often than the base: a
runtime release is a `JOB_RUNTIME_IMAGE` bump in the node's `.env`, with no image
build or ~GB upload, and a VM runs the same runtime as a container. The tag
pre-pulled at build time keeps the boot pull to the changed layers. The cost: a
registry the guest cannot reach fails the job at start, unless the image already
has that tag.

## Build (by hand, on a KVM box)

Requires `packer`, `qemu-system-x86_64` and `/dev/kvm` (`-var accelerator=tcg`
works without it, very slowly).

```sh
cd images/golden-vm
./build.sh                               # GPU image -> output/dev/nosana-golden-dev.qcow2
./build.sh -var install_nvidia=false     # CPU-only image
./build.sh -var image_version=<version>  # output/<version>/nosana-golden-<version>.qcow2
```

The baseline images pre-pulled into the guest's docker, for its layer cache only,
come from the repo's `.env` (`JOB_RUNTIME_IMAGE`, `FRP_SERVER_IMAGE`,
`RESOURCE_MANAGER_IMAGE`); `-var job_runtime_image=...` (`frp_image`,
`resource_manager_image`) overrides them.

**Two stages.** Packer's QEMU builder has no layer cache, so `build.sh` splits the
build to spare a launcher-only change the slow docker and NVIDIA steps:

- **base** (`base.pkr.hcl`, `scripts/00`, `10`, `20`): Ubuntu, docker, NVIDIA,
  socat. Cached as `output/base/<hash>/nosana-base-<hash>.qcow2`, the hash over
  those three scripts, `base.pkr.hcl`, `source.pkr.hcl` and `variables.pkr.hcl`.
- **launcher** (`launcher.pkr.hcl`, `scripts/30`, `99`): boots the cached base,
  installs `files/`, pre-pulls the baseline images, de-identifies. Every build.

`FORCE_BASE=1 ./build.sh` (or `rm -rf output/base`) rebuilds the base. A base
variable overridden on the command line (`install_nvidia`, `nvidia_driver_branch`,
the source image) is not in the hash: set it in `variables.pkr.hcl`, or use
`FORCE_BASE=1`, to avoid a stale base.

**Pinned base image.** `source_image_url` names a dated Ubuntu release
(`releases/noble/release-<date>/`), never `current/` (republished about daily), and
`source_image_checksum` is the literal `sha256:<digest>` from its `SHA256SUMS`, so
the base builds from the same verified bytes; both are in the hashed
`variables.pkr.hcl`. 24.04 is needed for its 6.8 kernel: on 22.04's 5.15 current
NVIDIA drivers do not build. To re-pin, pick a newer `release-<date>/` from
<https://cloud-images.ubuntu.com/releases/noble/> and copy the
`ubuntu-24.04-server-cloudimg-amd64.img` digest from its `SHA256SUMS`, updating
both variables together. Dated releases age out of the mirror: when the URL 404s,
re-pin (or self-mirror the image).

## Publish (Cloudflare R2)

```sh
R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...  ./publish.sh <version>
```

Compresses `SRC_IMAGE` (default `output/dev/nosana-golden-dev.qcow2`), uploads it
with its `.sha256` to `golden-vm/<version>/golden-vm-<version>.qcow2` and sets
`GOLDEN_VM_IMAGE=<url>` in the repo's `.env` (after `JOB_RUNTIME_IMAGE` if
absent): commit that. The node downloads the image into its cache before the job
loop and verifies it against the `.sha256`. Requires `qemu-img`, `sha256sum`,
`rclone`; `R2_ENDPOINT`, `R2_BUCKET`, `R2_PREFIX`, `PUBLIC_BASE` override the target.

**Always publish a new version**: nodes cache images by URL, so a key overwritten
in place never reaches a node that has it. Only a base or launcher change needs a
new image.

**Security updates** reach VMs only this way. The base masks apt's daily timers
(`apt-daily`, `apt-daily-upgrade`): left on, every VM would install the updates
released since the build at 06:00 UTC (plus up to an hour), and needrestart would
restart the guest's network and containerd under the running job, ending every
job that crosses that hour. So rebuild the base (`FORCE_BASE=1`) and publish
regularly, and at once for an update that matters to a job VM.

## Test

[`test/RUNBOOK.md`](test/RUNBOOK.md): boot the image with a hand-written seed and a
stub host behind the bridge (`test/boot-test.sh`), after every build and before
publishing.

## Reference

| File | What |
|---|---|
| `files/nosana-host-bridge.service` | the `host.sock` bridge (below) |
| `files/nosana-job-runtime.service`, `files/nosana-job-runtime` | the launcher (below) |
| `files/nosana-containers.slice`, `files/nosana-container-memory{,.service}` | every container, the sidecar included, under one memory budget (dockerd's `cgroup-parent`): the VM's RAM minus max(2 GiB, 5%), no swap, set at each boot since the VM's size is the node's choice |
| `files/nosana-nvidia-runtime.service` | makes the nvidia runtime Docker's default at boot; skipped on a CPU-only image |
| `files/nosana-cc-ready.service` | sets a CC-mode GPU's ready state at boot (confidential guests, below) |
| `scripts/*.sh` | the provisioning scripts of the two stages |
| `test/` | the boot test (`RUNBOOK.md`) |

**`runtime.env`** is `KEY=value` lines read literally (Docker `--env-file`
style, never sourced): the sidecar's environment of `docs/job-runtime-sidecar.md`
(`JOB_ADDRESS`, `JOB_KIND`, `NODE_ADDRESS`, `NOSANA_NETWORK`, `SOLANA_RPC`,
`FRP_SERVER_*`, `RESOURCE_MANAGER_IMAGE`, `NOSANA_NODE_VERSION`,
`JOB_RUNTIME_PORT`, ...) plus `JOB_RUNTIME_IMAGE` (the tag to run, required),
`HOST_VSOCK_PORT` (the node's vsock port at host CID 2, required) and
`GPU_POWER_LIMIT` (watts per GPU, optional). The node does not pass
`CONTAINER_RUNTIME`, `DOCKER_SOCKET` or `GPU`: the launcher adds
`CONTAINER_RUNTIME=docker`, `DOCKER_SOCKET=/var/run/docker.sock` and `GPU=all` (the
VM's GPUs are exactly the job's, renumbered from 0), and in a confidential guest
`TEE_RUNTIME=SEV-GUEST` (below).

**`nosana-host-bridge.service`** runs `socat UNIX-LISTEN:/var/lib/nosana/host/host.sock,fork,unlink-early,mode=0666 VSOCK-CONNECT:2:${HOST_VSOCK_PORT}`;
the node runs the mirror (`socat VSOCK-LISTEN:<port>,fork UNIX-CONNECT:<job dir>/host.sock`)
and serves `host.sock` as for a container. So the one socket between sidecar and
node (`GET /sign-auth`, `GET /stop`, `PUT /status`) is unchanged: the statuses go
out through it, the last carrying the result, and nothing else leaves the guest.
`Restart=always`, `OOMScoreAdjust=-1000`, `MemoryMin=32M`.

**`nosana-job-runtime.service`** runs the launcher in the foreground, its output on
the journal and the serial console (kept in the VM's log file by the node), with
`OOMScoreAdjust=-1000` and `MemoryMin=256M`. The launcher:

1. caps each GPU at `GPU_POWER_LIMIT` (`nvidia-smi -pl`), clamped to the card's
   range; a refused cap is logged and the job runs all the same (skipped
   without a GPU);
2. creates the `NOSANA_GATEWAY` network (`192.168.101.0/24`, as the node does);
3. pulls `JOB_RUNTIME_IMAGE`, 5 tries 10 s apart, else runs a local copy of it;
4. replaces a `job-runtime-<job>` container left from before a reboot, keeping its
   volume;
5. runs `job-runtime-<job>` as the node does on a container host: as the image's
   unprivileged user (uid 1000) with the docker socket's group added, never root
   (the job's directory opened and its seed made readable first);
   `--gpus all` when the guest has a GPU; on `NOSANA_GATEWAY` with alias
   `job-runtime-<job>`; the job's directory at `/nosana-host`, volume
   `job-runtime-<job>` at `/nosana-job-runtime`, the docker socket read-only;
   `--cap-drop ALL` but the four capabilities volume-bind needs, `--pid host` and
   no AppArmor or SELinux confinement, with `VOLUME_BINDS=enabled` (see
   `packages/job-runtime/volume-bind/README.md`), `--pids-limit 256`, the
   `com.nosana.job/node/service` labels. In addition: its API published on guest
   port 8080, which the node forwards to for its job API proxy, and
   `--oom-score-adj -1000`, so the kernel does not pick it when the job exhausts
   the memory budget they share.

**Self-powerdown.** When the sidecar exits, or the launcher fails before it, the VM
powers itself off at once: the sidecar exits only once the node has its final
status, or after retrying it for 30 minutes with the node gone, so nothing in the
guest is needed any more, and a launcher failure ends the job without the node
waiting on it. A node that never returns leaves a sidecar that stops the job at its
own expiry backstop and exits, so a VM never outlives its job's expiry by more than
that retry.

**Confidential guests.** The same image boots as an AMD SEV-SNP guest when the
host starts it confidentially, with the card in NVIDIA confidential-computing (CC)
mode. Three parts of the image serve that case and do nothing otherwise:

- the `sev-guest` module (from `linux-modules-extra`, which the cloud image leaves
  out), loaded at boot, gives the guest `/dev/sev-guest`, through which it asks for
  its SNP attestation report;
- the launcher then sets the sidecar's `TEE_RUNTIME=SEV-GUEST`, so an operation
  with `trusted_execution_env` gets `/dev/sev-guest` in its container;
- `nosana-cc-ready.service` sets a CC-mode card's ready state before the launcher
  starts: such a card refuses CUDA work until the guest OS's root does, which no job
  container can. A failed flip fails the unit. The card's NVIDIA attestation is not
  done in the guest.

Starting the VM confidentially is the node's part: `--cvm`
(`docs/vm-runtime.md`, "Confidential VMs").

**The NVIDIA driver** is baked in because VFIO passes the guest the PCI device, not
the driver, which is software in whichever OS owns the card: on the host the GPU is
bound to `vfio-pci`, in the guest runs the standard driver (full-card passthrough,
not a vGPU driver) with the container toolkit. The driver sets the *maximum* CUDA
version (`nvidia-smi`'s "CUDA Version"); the CUDA toolkit ships in each job's
container (e.g. `nvidia/cuda:13.0-base-...`), into which the toolkit injects the
driver, so CUDA 13 needs a driver of R580 or later. The build installs branch 580
(CUDA 13.0 production) with open kernel modules from NVIDIA's CUDA apt repo;
`nvidia_driver_branch` changes it (empty = latest, but new-feature branch 610 fails
its DKMS build). Open modules cover Turing+ consumer and all datacenter GPUs
(required on Hopper/Blackwell); pre-Turing cards need the proprietary
`cuda-drivers-<branch>`.

## Known gaps

- **Every VM job cold-pulls its workload images** and downloads its resources: the
  guest's docker dies with the VM's overlay.
- **OOM-kill reporting** (a job container killed for memory reported as such) is
  not in the runtime on main yet; a separate ticket.
- **Package drift**: the input cloud image is pinned, but the scripts install
  docker and the NVIDIA driver from live apt repos, so builds far apart can differ.
