# VM runtime (`--vm`, `--cvm`)

A node started with `--vm` runs each job's runtime in a VM of its own instead
of a sidecar container beside the node. The VM boots the **golden image**
(`images/golden-vm`), which pulls the same `nosana/job-runtime` image a
container node runs and runs it as a container in the guest, with the job's
GPUs passed through by VFIO. Everything else stays as on a container node:
the node claims, watches, stops and submits the job, and the runtime resolves,
runs and pins it (see [`job-runtime-sidecar.md`](job-runtime-sidecar.md)).
Why it is built this way is in [`vm-runtime-plan.md`](vm-runtime-plan.md).

With `--cvm` each VM boots as a confidential AMD SEV-SNP guest, its memory
encrypted; see [Confidential VMs](#confidential-vms---cvm).

Code: `src/NodeManager/node/job/VmJobRuntime.ts` (the node's side),
`src/NodeManager/node/job/selectJobRuntimeEnvironment.ts` (where `--vm` is
chosen, and the host checked), `src/NodeManager/provider/vmHost/`
(the host's GPUs, limits and work root, and `setup/` behind `vm-setup`),
`packages/vm-orchestrator` (QEMU, cloud-init, the image cache, and
`hostAccess/`, what the node's user may do) and `images/golden-vm` (the
guest).

## Host prerequisites

- Linux with KVM (`/dev/kvm`).
- On PATH: `qemu-system-x86_64`, `qemu-img`, `socat`, `genisoimage`, and
  `numactl` when the VMs' GPU reports a NUMA node (the VM is pinned to it). On
  Ubuntu: `qemu-system-x86 qemu-utils socat genisoimage numactl`; `ovmf` too
  for GPU VMs (several GPUs need UEFI to map their BARs; the node finds it).
- The IOMMU on (`intel_iommu=on` or `amd_iommu=on` on the kernel command line)
  and QEMU 9.0 or newer: GPUs pass through by the iommufd backend. The node
  moves each VM's GPUs to `vfio-pci` itself as the VM boots (both functions of
  the card, the GPU and its HDMI audio), and refuses a GPU a process still has
  open (a display server, a container) or one whose IOMMU group holds a device
  the host uses. A GPU stays on `vfio-pci` after its VM, until the host
  reboots or an operator binds it back.
- The node run natively on the host, as root or as a normal user once
  `sudo nosana-node vm-setup` has prepared the host for it (see
  [Running without root](#running-without-root-vm-setup)); or in the node's
  VM image, which carries the tools above (see
  [Running in a container](#running-in-a-container)). The default node image
  has neither QEMU nor the host's devices. Either way the host needs the
  node's container runtime (docker, or podman), which runs the node's own API
  proxy.
- For GPU VMs, Linux 6.6 or newer: iommufd passthrough opens each GPU's VFIO
  device node (`/dev/vfio/devices/vfioN`, `CONFIG_VFIO_DEVICE_CDEV`).
- The node's data directory (`--config`, default `~/.nosana`) on a real disk
  with room for an overlay per VM and the golden image: the VMs live in its
  `vms` folder, and the node refuses one on a tmpfs.
- `GOLDEN_VM_IMAGE` set in `.env` (an `https://` URL; `images/golden-vm/publish.sh`
  writes it).

The node checks the rest at start, QEMU's iommufd too when the VMs get GPUs,
and refuses `--vm` with what is missing. It also checks what its user may do
(`findVmHostAccessProblems`): open `/dev/kvm` and `/dev/vhost-vsock`; for GPU
VMs, find each GPU already on `vfio-pci` unless it runs as root, open
`/dev/iommu` and the GPUs' VFIO nodes, and lock the VM's memory; and write the
work root, its dirs and the image cache's. It names every gap in one error,
pointing at `vm-setup`. The GPUs themselves are checked as each VM boots, and a
GPU that cannot be taken fails that job, naming why.

## Running without root (`vm-setup`)

Only binding the GPUs to `vfio-pci` and loading its kernel modules need root;
QEMU itself does not. `nosana-node vm-setup`, run with `sudo` once per boot,
does the root part, so the node can run as a normal user:

```sh
sudo nosana-node vm-setup --gpu 0   # the node's --gpu; --user <name> (default: $SUDO_USER), --config
nosana-node start --vm --gpu 0      # no sudo
```

For that user it:

1. adds them to the `kvm` group if they are not in it (at their next login);
2. loads `vhost_vsock`, and moves the GPUs to `vfio-pci` as a boot does
   (loading `vfio-pci` and `iommufd`, refusing a GPU in use);
3. gives the `kvm` group read-write access to `/dev/vhost-vsock`, `/dev/iommu`,
   each GPU's `/dev/vfio/devices/vfioN` and, on an SEV host, `/dev/sev`,
   keeping root as their owner;
4. lifts their locked-memory limit (VFIO pins the guest's RAM) in
   `/etc/security/limits.d/99-nosana-vm.conf`, at their next login, and at
   once in the shell that ran `sudo` (`prlimit`), so it can start the node;
5. hands them the work root (`<config>/vms`, `~` their home), which an earlier
   run as root left root's.

The binding and the devices' modes **last until reboot**: nothing is installed
to run at boot, so `vm-setup` is run again after one. A GPU it bound stays on
`vfio-pci`, out of the host's reach, until then; a boot finds it there and
binds nothing. Running the node as root needs none of this: it binds each
VM's GPUs as the VM boots.

New login sessions pick up the `kvm` group and the memlock limit; on a desktop,
terminals may take their limits from the user's systemd manager instead, so
one still on the old limit raises it with
`sudo prlimit --pid $$ --memlock=unlimited:unlimited`.

## Running in a container

`nosana/nosana-node:vm` (`:<version>-vm` for a release) is the node's image
with QEMU 10.2, OVMF, `socat`, `genisoimage` and `numactl` (the Dockerfile's
`vm` target, on Ubuntu 26.04). Like the default image it runs the
auto-update wrapper, which installs `@nosana/node` from npm and keeps it up
to date. One container per node:

```sh
docker run -d --name nosana-node-0 --restart unless-stopped \
  --network NOSANA_GATEWAY --privileged --pid host --ulimit memlock=-1:-1 \
  -v /srv/nosana/node-0:/root/.nosana \
  -v /srv/nosana/wallets/node-0.json:/root/.nosana/nosana_key.json:ro \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /run/nosana/vsock-cids:/run/nosana/vsock-cids \
  -e FRP_NODE_INTERNAL_HOSTNAME=nosana-node-0 \
  nosana/nosana-node:vm \
  start --cvm --gpu 0 --docker /var/run/docker.sock
```

- `--privileged`: the node opens `/dev/kvm`, `/dev/vhost-vsock`, `/dev/iommu`,
  the GPUs' VFIO nodes and `/dev/sev`, and moves the GPUs to `vfio-pci` in
  sysfs; it runs as root in the container, so `vm-setup` is not needed.
- `--pid host`: the vsock CID locks record the PID of the QEMU that holds each
  CID, and every node on the host must read them alike.
- `/run/nosana/vsock-cids`: the host's one CID registry, shared by every node
  container on it (and any node run natively), so no two VMs claim a CID.
- `--ulimit memlock`: VFIO pins the guest's RAM.
- The data directory (`/root/.nosana`) on a real disk with room for the VMs
  (see the prerequisites); the wallet beside it.
- The host's docker socket, with `--docker` naming it: the node runs its API
  proxy and benchmarks there.
- `NOSANA_GATEWAY` and `FRP_NODE_INTERNAL_HOSTNAME` set to the container's
  name: the API proxy reaches the node by that name on that network. Several
  nodes on a host each take their own name.

## Flags and environment

| Flag | Env fallback | What |
| --- | --- | --- |
| `--vm` | | Run jobs in VMs. On `nosana node start` and `nosana node run`. |
| `--cvm` | | Run jobs in confidential (SEV-SNP) VMs; sets `--vm` too. On `nosana node start` and `nosana node run`. |
| `--gpu <list\|all>` | | The GPUs the VMs get, each an NVIDIA index (PCI-bus order, as `nvidia-smi` numbers them) or a PCI address (`0000:07:00.0`); default every NVIDIA GPU on the host. |
| `--cores <n>` | `VM_NODE_CPUS` | vCPUs per VM; default all but `VM_HOST_RESERVE_CPUS` (1). |
| `--ram <gib>` | `VM_NODE_MEMORY` | Memory per VM; default all but `VM_HOST_RESERVE_MEMORY` (max 2 GiB, 10%). |
| `--disk <gib>` | | Disk per VM, capped by the space free; default the free space less max(10 GiB, 10%). |
| `--gpu-power-limit <watts>` | | Power cap the guest sets on each GPU. |
| `--config <path>` | | The node's data directory; the VMs and the golden image live in its `vms` folder. |

The rest is found on the host: the UEFI firmware for GPU VMs, and the GPU's
NUMA node, which its VM's cores and memory are pinned to.

Several nodes can share a host by splitting it with these flags, one
`nosana node start --vm` per slice with its own `--config` and GPUs.

## Confidential VMs (`--cvm`)

A `--cvm` node boots each job's VM as an AMD SEV-SNP guest: the host cannot
read its memory. Everything else is as for `--vm`: the same golden image, the
same sidecar, the GPUs passed through the same way. A GPU in NVIDIA
confidential-computing mode keeps the job's GPU memory and its transfers
private too; putting the cards in that mode is the host's part (NVIDIA's
`nvtrust` tools), and the image makes a CC-mode card ready at boot
(`images/golden-vm/README.md`, "Confidential guests").

On top of `--vm`'s prerequisites the host needs:

- an AMD EPYC with SEV-SNP enabled in the BIOS and the kernel:
  `/sys/module/kvm_amd/parameters/sev_snp` reads `Y`;
- the OVMF firmware (`ovmf` package), which runs the SEV-SNP launch, with or
  without GPUs;
- QEMU 10.1 or newer, the first to pass a GPU through to an SEV-SNP guest
  (10.0 boots the guest, then exits at the GPU: "Cannot set discarding of RAM
  broken");
- `/dev/sev` open to the node's user (`vm-setup` grants it to the `kvm` group).

The node checks all of it at start and refuses `--cvm` naming every gap.

What changes in the VM's QEMU command (`buildQemuArgs`): the machine is backed
by an `sev-snp-guest` object (C-bit 51 and one reduced physical address bit,
as on every SNP-capable EPYC; policy `0x30000`), it always boots OVMF, and
every virtio device (the disks, the network, vsock) carries
`iommu_platform=on,disable-legacy=on,romfile=`. A confidential guest's memory
is private by default, and those options make a device's DMA go through pages
the guest shares; without them a confidential VM with a GPU aborts at boot.

Inside the guest, the image loads `sev-guest`, so the guest has
`/dev/sev-guest`, and the launcher then sets the sidecar's
`TEE_RUNTIME=SEV-GUEST`: an operation with `trusted_execution_env` gets that
device and can ask for its attestation report. Nothing checks such a report
for the node: a market that needs confidential nodes gates them by its own
metrics.

## How a job runs

The node makes the job's directory and writes its seed there, as for a
container, and serves `host.sock` in it. It moves the VM's GPUs to `vfio-pci`
where they are not yet (unbinding them from `nvidia` and `snd_hda_intel`), then creates a qcow2 overlay over
the cached golden image in `<data dir>/vms/nosana-vm-<random>`, and boots QEMU
on it with the job's GPUs, a vsock device and a forward from a free host port
to the guest's port 8080. Cloud-init writes the seed and the runtime's
environment (the sidecar's, plus the runtime image, the vsock port and the GPU
cap) into the guest. A host `socat` connects the guest's vsock connections to
`host.sock`, and the guest's `nosana-host-bridge.service` serves them as
`/var/lib/nosana/host/host.sock`, so the runtime's `GET /sign-auth`, `GET /stop`
and `PUT /status` reach the node as from a container.

In the guest, `nosana-job-runtime.service` pulls `JOB_RUNTIME_IMAGE` and runs
it with the job's directory bound in and the guest's docker socket, and the
runtime runs the job's containers on that docker. It publishes the job API with
its own frpc as on a container node; the node's legacy `/job/<id>/*` proxy
reaches it at `http://127.0.0.1:<forwarded port>`. The runtime's console goes to
the serial console, which the node keeps in the work dir's `console.log`.

On the node's console, a VM's setup (the golden image, the boot) is one
`Setting up VM` spinner; inside the benchmark's bar it stays until the first op
reports. Its boot steps go to the node's log stream (`VmJobRuntime.step`), not
the console.

When the node has a status carrying the result, it sends an ACPI powerdown,
gives the guest 20 s, destroys QEMU and the bridge, waits for QEMU to be reaped
before freeing the GPU, removes the work dir and submits. The guest's cache
(images, resources) dies with its overlay: every VM job pulls and downloads
afresh, and nothing is written back to the node's cache records.

QEMU and the bridge are spawned detached (their own session, output to files in
the work dir), so they outlive the node process. The node records each VM in
its database (`nosana_db.json`, `resources.vms`, by job: work dir, QEMU and
bridge pids, CID, ports, base image, GPUs) and drops the record with the VM.

The market benchmark and `nosana node run --vm` run through the same path, so
a benchmark measures the guest. `nosana node run --vm` follows the VM's
`console.log` as it grows (boot messages, then the runtime's entries, rendered
as on a container node) and destroys the VM when the run ends or on Ctrl+C,
after the runtime has stopped the job.

## Node restarts

- A node killed or crashed mid-job (an update, `kill -9`) leaves the VM
  running. The next node start finds the live job's record, attaches (QMP, the
  console, a new bridge if the old one is gone) and waits for the result as
  before. Every other recorded VM is destroyed, and any `nosana-vm-*` work dir
  with no record and no QEMU naming it (older than 10 minutes, so a co-tenant's
  boot is left alone) is removed.
- A record whose QEMU is gone is the job's end: the job is finished on the
  last status the node has (its result, else an outcome-only pin). What the
  VM left is released: its host bridge is killed (so the CID's vsock port is
  free for the next VM), its CID lock and GPUs freed, its work dir removed.
- A node stopped with SIGINT/SIGTERM quits the job and destroys the VM, as it
  removes a sidecar.
- A node that never comes back: the runtime in the guest stops the job at its
  expiry backstop (2 minutes past the deadline), retries its final status for
  up to 30 minutes, exits, and the guest powers itself off.

**A VM is never restarted.** The workload runs in a container in the guest and
cannot bring the VM down, so a VM that stops before its result (QEMU killed,
the host's OOM killer, a guest panic) ends the job, where a sidecar container
would be started again. Its serial console, which its work dir takes with it,
is kept first as `<config>/vms/logs/<job>.console.log`, and its last 30 lines
are printed with the error: the guest's side of why is only there.

## Images

- `GOLDEN_VM_IMAGE` names the golden image; it changes only when the base
  (Ubuntu, Docker, the NVIDIA driver, the launcher) does. Build and publish it
  by hand on a KVM host (`images/golden-vm/README.md`), and commit the `.env`
  bump.
- Before each job loop the node downloads it into
  `<data dir>/vms/nosana-vm-images` if missing (verified against the published
  `.sha256`, under a per-image lock). A failure is logged and
  the node goes on; the job's start tries again and fails the job with the
  image's name if it still cannot.
- After every VM is removed, and at start, every cached image that is not the
  configured one and that no VM on the host still runs on is deleted.
- A VM runs out on the image it booted: a node updated mid-job leaves it be,
  and the next job boots the new image.
- `JOB_RUNTIME_IMAGE` bumps need no image work: each VM pulls the tag the node
  names at boot (the image pre-pulls a baseline tag, so only changed layers
  come down).
- The runtime must send its status as `PUT /status` over `host.sock`, as the
  one built from this branch does. `nosana/job-runtime:v0.2.5` and older write
  `status.json` into their own job directory instead, which is the guest's in a
  VM: the node never sees a result, and the job ends without one.

## Testing

Unit:

```sh
APP_ENV=development DOCKER_CERT_PATH= npx vitest run src/NodeManager/node/job src/NodeManager/provider packages/vm-orchestrator
```

The golden image alone, without a node: `images/golden-vm/test/RUNBOOK.md`.

On a VFIO host (devnet, `nosana node start --vm`; check after cases A to D
that no `qemu-system` or `socat VSOCK-LISTEN` process of the job is left, its
`nosana-vm-*` dir is gone, `resources.vms` in `nosana_db.json` is empty and
the GPU is back on `vfio-pci` with nothing holding it):

- **A. Node killed mid-job.** `kill -9` the node while a job runs, start it
  again with the same flags. It logs `Reattached to the runtime of job`, the
  job finishes in the same VM and its result is submitted.
- **B. QEMU killed.** `kill -9` the job's `qemu-system-x86_64`. The node does
  not start it again: the job finishes on the last status it had, and is
  submitted.
- **C. Update mid-job.** The wrapper's compose (`auto-update/seed.compose.yml`)
  is container-only, so run the wrapper natively (see `docs/auto-update.md`)
  with `--vm`. Bump `GOLDEN_VM_IMAGE` and `JOB_RUNTIME_IMAGE`, publish a
  version, and let it install while a job runs. The node leaves at its wait on
  the job, the new node attaches, the VM runs out on the old base, the sweep
  after it deletes the old image, and the next job boots the bumped image and
  pulls the bumped runtime (`console.log` shows the pull).
- **D. Node down past expiry.** Stop the node with `kill -9` mid-job and start
  it again after the job's deadline. It stops the VM's job through `host.sock`
  (`attachExpired`) and submits. Back within 2 minutes of the deadline the node
  stops it; later, the runtime has stopped it as expired itself and its final
  status lands once the node is back.
- **E. Node never comes back.** `kill -9` the node mid-job and leave it down.
  Two minutes past the deadline the runtime stops the job, its final status is
  retried for 30 minutes, it exits, and the guest powers off: QEMU gone, GPU
  free. The bridge, the work dir and the record wait for
  the next node start, which releases them.
