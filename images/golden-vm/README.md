# Nosana golden VM image

A bootable VM disk (`qcow2`) that a `--vm` node boots for each job. It holds a
**base** (Ubuntu, Docker, the NVIDIA driver, socat) and a small **launcher**,
and nothing of the job runtime itself: at boot the guest pulls the
`nosana/job-runtime` image the node names and runs it as a container, the
same sidecar a container node runs beside itself (see
[`docs/job-runtime-sidecar.md`](../../docs/job-runtime-sidecar.md) and
[`docs/vm-runtime-plan.md`](../../docs/vm-runtime-plan.md)).

Built with **Packer** on top of the Ubuntu cloud image, so the result is a real
bootable disk with kernel, bootloader and cloud-init intact.

## What's inside

| Layer | Why |
|---|---|
| Ubuntu 24.04 cloud base + cloud-init | bootable disk; 6.8 kernel so the NVIDIA driver builds; cloud-init writes the job's directory at boot |
| Docker engine (`dockerd` + containerd) | runs the job runtime sidecar, which runs the job's containers beside it |
| NVIDIA driver (open, branch 580) + `nvidia-container-toolkit` | so a GPU passed through to the guest is usable, and dockerd can inject it into containers; `nosana-nvidia-runtime.service` makes the nvidia runtime Docker's default at boot |
| `nosana-containers.slice` + `nosana-container-memory.service` | every container (sidecar included) shares one memory budget: the VM's RAM minus max(2 GiB, 5%), set at each boot since the VM's size is the node's choice |
| `socat` | the guest end of the job's `host.sock` bridge |
| `nosana-host-bridge.service` | serves `/var/lib/nosana/host/host.sock`, each connection carried over vsock to the node |
| `nosana-job-runtime.service` (`/usr/local/sbin/nosana-job-runtime`) | caps GPU power, pulls and runs `nosana/job-runtime`, then powers the VM off |
| baseline `nosana/job-runtime`, frpc and resource-manager images | pre-pulled into the guest's docker for the layer cache only |

No Node.js, no copy of this repo, no ts-node.

## Why the runtime is pulled at boot

The runtime changes far more often than the base. Baking it in would mean a
Packer build and a ~GB upload per runtime release; pulling it at boot means the
image is rebuilt only when the base changes, and a node runs whichever
`JOB_RUNTIME_IMAGE` its `.env` names, in a VM as in a container. The tag
pre-pulled at build time keeps the boot pull to the layers that changed since.
The cost: a registry that can't be reached fails a VM job at start (the
launcher retries, then falls back to a copy the image already has under that
tag, if any).

## The contract with the node

The node writes the job's directory into the guest by cloud-init
(`packages/vm-orchestrator/src/buildCloudInit.ts`):

| Guest path | What |
|---|---|
| `/var/lib/nosana/host/seed.json` | the sidecar's seed, as the node writes it into the job's directory on a container host |
| `/var/lib/nosana/runtime.env` | the sidecar's environment, `KEY=value` lines read literally (Docker `--env-file` style) |

Both units are gated on `seed.json` (`ConditionPathExists`), so the image booted
without one is a plain interactive box.

`runtime.env` carries the sidecar's environment table of
`docs/job-runtime-sidecar.md` (`JOB_ADDRESS`, `JOB_KIND`, `NODE_ADDRESS`,
`NOSANA_NETWORK`, `SOLANA_RPC`, `FRP_SERVER_ADDR`, `FRP_SERVER_PORT`,
`FRP_SERVER_IMAGE`, `RESOURCE_MANAGER_IMAGE`, `NOSANA_NODE_VERSION`,
`JOB_RUNTIME_PORT`, ...) plus three for the launcher:

| Variable | Use |
|---|---|
| `JOB_RUNTIME_IMAGE` | the `nosana/job-runtime` tag to pull and run (required) |
| `HOST_VSOCK_PORT` | the node's vsock port the bridge connects to, at host CID 2 (required) |
| `GPU_POWER_LIMIT` | watts per GPU, applied with `nvidia-smi -pl` before the runtime starts (optional) |

The launcher reads `JOB_ADDRESS`, `NODE_ADDRESS`, `JOB_RUNTIME_IMAGE`,
`JOB_RUNTIME_PORT` and `GPU_POWER_LIMIT` itself and passes the whole file to
the container, adding what only the guest knows: `CONTAINER_RUNTIME=docker`,
`DOCKER_SOCKET=/var/run/docker.sock` and `GPU=all` (the VM's GPUs are exactly
the job's, renumbered from 0).

### `nosana-host-bridge.service`

```
socat UNIX-LISTEN:/var/lib/nosana/host/host.sock,fork,unlink-early,mode=0666 VSOCK-CONNECT:2:${HOST_VSOCK_PORT}
```

The node runs the mirror on the host (`socat VSOCK-LISTEN:<port>,fork
UNIX-CONNECT:<job dir>/host.sock`) and serves `host.sock` in the job's
directory as for a container. So the one socket between the runtime and the
node (`GET /sign-auth`, `GET /stop`, `PUT /status`) is unchanged: the statuses
go out through it, the last carrying the result, and nothing else leaves the
guest. `Restart=always`, `OOMScoreAdjust=-1000`.

### `nosana-job-runtime.service`

Runs `/usr/local/sbin/nosana-job-runtime` in the foreground, its output on the
journal and the serial console (which the node keeps in the VM's log file):

1. caps each GPU at `GPU_POWER_LIMIT`, clamped to the card's supported range
   (a refused cap is logged; the job runs all the same). Skipped on a guest
   with no GPU;
2. creates `NOSANA_GATEWAY` (`192.168.101.0/24`, as the node does);
3. `docker pull $JOB_RUNTIME_IMAGE`, 5 tries 10 s apart;
4. runs `job-runtime-<job>` as the node does on a container host: as the
   image's unprivileged user with the docker socket's group added (the job's
   directory opened and its seed made readable first), `--gpus all` when the
   guest has a GPU, on `NOSANA_GATEWAY`
   with alias `job-runtime-<job>`, the job's directory bound at
   `/nosana-host`, volume `job-runtime-<job>` at `/nosana-job-runtime`, the
   docker socket read-only, `--cap-drop ALL`, `no-new-privileges`,
   `--pids-limit 256`, the `com.nosana.job/node/service` labels. In addition
   its API is published on guest port 8080, which the node forwards to for its
   job API proxy, and `--oom-score-adj -1000` keeps the kernel from picking
   it when the job exhausts the containers' memory budget it shares.

`OOMScoreAdjust=-1000`, `MemoryMin=256M` for the script and the docker CLI
attached to the sidecar.

### Self-powerdown

When the sidecar exits (or the launcher fails before it starts), the VM powers
itself off **10 minutes** later. Normally the node, holding the final status,
sends an ACPI powerdown within seconds and the 10 minutes never run out; they
only cover a node restarting during the finish. A node that never comes back
leaves a runtime that stops the job at its own expiry backstop and exits, so a
VM never outlives its job's expiry by more than those 10 minutes. A shutdown
already underway (the node's powerdown) does not wait.

## Why the NVIDIA driver is baked in (not passed through)

VFIO passthrough hands the guest the **hardware** PCI device, not the **driver**. A
driver is software that runs in whichever OS owns the device, so it must live in the
guest — it does not travel with the card. On the **host** the GPU is bound to
`vfio-pci` (not nvidia) and surrendered; in the **guest** we install the normal
driver (full-card passthrough → standard driver, *not* a vGPU guest driver) plus the
container toolkit so the in-guest dockerd can give containers the GPU.

**Driver vs CUDA toolkit — two layers, two places.** The driver is baked into this
image and sets the *maximum* CUDA version the box can run (the "CUDA Version"
`nvidia-smi` prints). The CUDA *toolkit* (libraries, `nvcc`) is **not** in this image
— it ships in each job's container (e.g. `nvidia/cuda:13.0-base-...`), and the
container toolkit injects the baked driver into it at runtime. So "support CUDA 13"
means "bake a driver ≥ R580"; jobs then choose their own `cuda:13` base image.

The build installs the **580** branch (the CUDA 13.0 production branch) of the
driver with open kernel modules from NVIDIA's CUDA apt repo; change it with
`nvidia_driver_branch` in `variables.pkr.hcl`. Open modules cover Turing+
consumer and all datacenter GPUs (required on Hopper/Blackwell); pre-Turing cards
need the proprietary driver instead.

## Build (by hand, on a KVM box)

Host prerequisites: `packer`, `qemu-system-x86_64`, and `/dev/kvm` (for the default
`kvm` accelerator; `-var accelerator=tcg` works without it, very slowly).

```sh
cd images/golden-vm
./build.sh                                   # GPU image -> output/dev/nosana-golden-dev.qcow2
./build.sh -var install_nvidia=false         # CPU-only image
./build.sh -var image_version=<version>      # output/<version>/nosana-golden-<version>.qcow2
```

The baseline images pre-pulled into the guest come from the repo's `.env`
(`JOB_RUNTIME_IMAGE`, `FRP_SERVER_IMAGE`, `RESOURCE_MANAGER_IMAGE`);
`-var job_runtime_image=...` (`frp_image`, `resource_manager_image`) overrides
them.

### Two-stage (cached) build

Packer's QEMU builder has no layer cache, so the build is split so a
launcher-only change doesn't re-run docker + the (slow) NVIDIA driver build:

- **Stage 1 — base** (`base.pkr.hcl`): Ubuntu + docker + NVIDIA + socat
  (`scripts/00`, `10`, `20`). Expensive but stable. `build.sh` caches it by a
  content hash of the base scripts + `base.pkr.hcl` + `source.pkr.hcl` +
  `variables.pkr.hcl` and
  reuses `output/base/<hash>/nosana-base-<hash>.qcow2` until that changes.
- **Stage 2 — launcher** (`launcher.pkr.hcl`): boots the cached base, installs
  the units and the launcher, pre-pulls the baseline images, then
  de-identifies (`scripts/30`, `99`). Runs on every build.

Force a base rebuild with `FORCE_BASE=1 ./build.sh` (or `rm -rf output/base`).
Overriding a base-affecting var on the CLI (`install_nvidia`,
`nvidia_driver_branch`, source image) rather than in `variables.pkr.hcl` is NOT
reflected in the hash — use `FORCE_BASE=1` so you don't get a stale base.

### Pinned base image (reproducibility)

`source_image_url` points at a **dated** Ubuntu release
(`releases/noble/release-<date>/…`), never the `current/` alias, and
`source_image_checksum` is a literal `sha256:<digest>` from that release's
`SHA256SUMS`. So the base always builds from the exact same verified bytes rather
than "whatever `current/` was republished as today". Both live in
`variables.pkr.hcl`, which `build.sh` folds into the base cache key — so bumping
the pin busts the cached base and rebuilds it, and a moving upstream can never pair
with a stale cached base.

To bump the pin: pick a newer `release-<date>/` from
<https://cloud-images.ubuntu.com/releases/noble/>, copy the
`ubuntu-24.04-server-cloudimg-amd64.img` digest from that dir's `SHA256SUMS`, and
update **both** vars together. Dated release dirs eventually age out of the mirror;
when the URL 404s, re-pin to a newer release (or self-mirror the artifact).

## Publish (Cloudflare R2)

```sh
R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...  ./publish.sh <version>
```

Compresses the built qcow2 (`SRC_IMAGE`, default `output/dev/nosana-golden-dev.qcow2`),
hashes it, and uploads it with its `.sha256` to R2 under
`golden-vm/<version>/golden-vm-<version>.qcow2`. The node downloads it into its
image cache before the job loop and verifies it against the `.sha256`. Then it
sets `GOLDEN_VM_IMAGE=<url>` in the repo's `.env` (added after
`JOB_RUNTIME_IMAGE` if absent): commit that. Requires `rclone`, `qemu-img`,
`sha256sum`; `R2_ENDPOINT`, `R2_BUCKET`, `R2_PREFIX` and `PUBLIC_BASE` override
the target.

**Always publish a new version.** Nodes cache images by URL, so a key
overwritten in place never reaches a node that already has it.

The image is needed only when the base or the launcher changes; a runtime
release is a `JOB_RUNTIME_IMAGE` bump in `.env`, nothing here.

## Testing it

[`test/RUNBOOK.md`](test/RUNBOOK.md): boot the image by hand with a hand-written
seed and a stub host behind the bridge (`test/boot-test.sh`).

## Known gaps

- **Every VM job cold-pulls its workload images** and downloads its resources:
  the guest's docker dies with the VM's overlay.
- **OOM-kill reporting** (a job container killed for memory reported as such)
  is not in the runtime on main yet; a separate ticket.
- **Package drift**: the input cloud image is pinned, but the provisioning
  scripts `apt install` docker and the NVIDIA driver from live repos, so two
  builds far apart in time can differ.
