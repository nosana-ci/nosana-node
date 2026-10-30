# VM runtime: bringing the VM-POC orchestrator onto main

Action plan, written 2026-10-27 against main `f0d9aa5` and VM-POC `0ab4d03`,
revised the same day after Matthew's review. Each phase is built on main,
green, and tested on real hardware before the next; VM-POC is a reference
for shape, never a source to merge from.

**Scope of this stage: plain VMs only (`--vm`).** Confidential VMs are a
later stage with their own plan: nothing here prepares for them, and the
SEV-SNP paths of VM-POC (`--cvm`, `ConfidentialGuestConfig`, OVMF for SEV,
the confidential virtio properties, the QEMU version gate, `TEE_RUNTIME=
SEV-GUEST`, the `sev-guest` module and `cc-ready` unit in the image) are left
out of the port. Raw `vm/run` poster ops are also out: `--vm` is the only
way a VM comes up, and the cloud-init `cmd` mode, `VmReverseProxy`, SSH key
injection and the serial exit sentinel go with them.

## The target in one paragraph

Main's node already runs every job in a **job runtime sidecar** started with
nothing but the job address, meeting it in the job's directory (`seed.json`
in, `status.json` + `resources.json` out) and over the node-served
`host.sock` (`GET /sign-auth`, `GET /stop`). See `docs/job-runtime-sidecar.md`.
A VM node runs the **same `nosana/job-runtime` image as a container inside a
golden VM**: the guest pulls the tag the node names in its environment when
the VM boots, the job directory arrives by cloud-init, and the one socket between
them, which now carries the status too, is bridged over vsock. The node learns a second way to start, watch,
stop and remove a job's runtime; the runtime package does not change, and the
golden image holds only the base (docker, NVIDIA driver, socat, the launcher),
so it is rebuilt when the base changes, not when the runtime does. What
VM-POC built as `vm-service` + `task-engine` + `contracts` + the environment
auto-wrap (presets, seed and completion stores, capability gate,
`VmOrchestrator` as a TaskManager op) is not needed: on main the node runs no
TaskManager, and the sidecar already is the in-VM engine.

What carries over from VM-POC nearly as is: `QemuHypervisor` (VFIO GPUs, OVMF
for multi-GPU BARs, NUMA pinning, `cache=none` overlay, disk sizing, the
GPU-reap wait before release, vsock + CID registry, stale-workdir sweep),
`buildQemuArgs`, `buildCloudInit`, `QmpClient`, `CidRegistry` (guest CIDs
are still what the bridge port derives from), `VmSpec`,
`vmImageResolver` (lock + sha256), `vmHostConfig` and the
`--cores/--ram/--disk/--gpu-power-limit` flags, `--vm`, and the golden image
base stage (docker, NVIDIA open driver 580, containers slice + memory budget,
nvidia runtime default, socat).

## How the pieces map

| Sidecar on the host (today) | Inside the golden VM |
| --- | --- |
| `docker run nosana/job-runtime:<tag>` with env, image pulled before the job loop | the guest's `nosana-job-runtime.service` does `docker pull` of the `JOB_RUNTIME_IMAGE` named in `/var/lib/nosana/runtime.env`, then runs it with the same env. A baseline tag is pre-pulled at image build so the pull at boot fetches changed layers only. |
| `seed.json` written by the node into the job dir | cloud-init `write_files` → `/var/lib/nosana/host/seed.json` (+ `runtime.env`) |
| `host.sock` served by the node in the job dir | node still serves it in the job dir; host `socat VSOCK-LISTEN:<port>,fork UNIX-CONNECT:<jobdir>/host.sock`, guest `socat UNIX-LISTEN:/var/lib/nosana/host/host.sock,fork VSOCK-CONNECT:2:<port>` (VM-POC's signing-plane bridge, reused for the whole socket). `JobRuntimeHost` and `HostClient` unchanged. |
| sidecar `PUT /status` to `host.sock` (after Phase 0b, below); the node writes `status.json` in the job dir | identical: the runtime's `PUT /status` goes through the bridged socket and the node writes the same file. No second channel, no polling, no grace timers; nothing but what the runtime sends ever leaves the guest. |
| `resources.json` written back to the node's cache | ignored: the guest's image/volume cache is the ephemeral overlay; `seed.resources` is an empty snapshot |
| sidecar sends its last status (the one with `result`) and exits 0 | the same; the node, holding a status with `result`, sends ACPI powerdown and then destroys. The guest powers itself off 10 minutes after the container exits if no powerdown came (see Process ownership). |
| job API published by the sidecar's own frpc at `<job>.<frp>` | same, from the guest's dockerd (frpc and resource-manager tags from the env, as today) |
| node's legacy `/job/:id/*` proxy → sidecar's gateway IP | QEMU `hostfwd` of guest `8080` to a host port; `jobRuntimeUrl` answers `http://127.0.0.1:<port>` |
| `GPU` env, nvidia runtime | VFIO passthrough; the guest launcher applies `nvidia-smi -pl <GPU_POWER_LIMIT>` before starting the container |

## Image management

- `GOLDEN_VM_IMAGE` in `.env` names the one golden image a node boots, like
  `JOB_RUNTIME_IMAGE` names the sidecar image. No presets. A manual
  `golden image` CI job (Packer needs KVM) publishes and bumps it; it runs
  when the base changes, which is rarely.
- Before each job loop (`Node.pullJobRuntimeImage` → `environment.prepare()`)
  the node resolves `GOLDEN_VM_IMAGE` into the shared cache: download to
  `<file>.part.<pid>` under the per-image lock, verify the published sha256,
  rename. Best effort, like the sidecar pull.
- **After every VM is removed, and in the startup sweep, every cached image
  that is not the configured one and that no VM on the host still backs is
  deleted** (one `qemu-img info --force-share` per `nosana-vm-*/overlay.qcow2`
  under the work root gives the backing files; the sweep takes each image's
  lock so it never races a co-tenant's download or boot). A VM never swaps
  image mid-run (`isOutdated` is always false for a VM): a node updated
  mid-job runs its VM out on the old base, the sweep after that VM removes
  the old base once no co-tenant backs it either, and the next job boots the
  new one. A co-tenant still on the old config re-downloads it at its next
  boot, which only happens during a staggered rollout.
- The runtime tag changes without any image work: `JOB_RUNTIME_IMAGE` bumps
  in `.env` as today, and the next VM pulls it at boot.
- The work root (overlays, image cache) is the node's data directory's `vms`
  folder (`--config`, default `~/.nosana`); the node refuses a tmpfs work root
  (the fleet launcher's preflight moves into the node). Each node keeps its own
  copy of the golden image there.

## Process ownership: who holds QEMU while the node restarts

VM-POC spawns QEMU and the socat bridges as piped children of the node, so
they die with it. For the mid-job update (the node leaves at the wait on its
runtime, the next node takes the job over) the VM must outlive the node
process, and a VM must never be left running with nobody to tear it down.

Three ways to get there:

1. **Spawn from the auto-update wrapper** (Matthew's idea): the wrapper is the
   long-lived process, so VMs are tied to it. Against it: the wrapper is the
   one piece that must stay small and stable (it installs node versions; a
   hypervisor fix would mean a wrapper release), not every node runs under it
   (the fleet launcher, dev runs), the wrapper's Docker image cannot host
   QEMU anyway (`/dev/kvm`, VFIO, the work root), and the wrapper can die
   too, so the next node still has to find the VM by pid and re-attach. Being
   the parent buys nothing a database record does not.
2. **A transient systemd unit** (`systemd-run --unit nosana-vm-<job> ...`):
   QEMU is owned by pid 1 with a cgroup, `systemctl stop` for teardown,
   `is-active` for liveness, the journal for the console. The strongest "tied
   to the system" property, but it needs systemd and the privilege to use it
   (root, or a user manager with lingering plus VFIO access), which is one
   more thing an operator has to set up.
3. **Detached spawn from the node** (`setsid`, stdio to files in the
   workdir), the VM recorded in the node's database (`nosana_db.json`, via
   `NodeRepository`: job, workdir, `qemuPid`, `bridgePids`, `cid`, ports,
   sockets, base image), and liveness = pid alive and its command line names
   the workdir (VM-POC's sweep already checks this). The next node attaches
   from its record; a record whose job is not the live one is reaped.

**Chosen (Matthew, 2026-10-27): 3, the VM record in `db.json`, with a
guest-side bound on the VM's life.** It needs no new host dependency, and
every path that would leave a VM dangling is closed: a node stopped with SIGINT/SIGTERM quits the job and destroys the VM
(as today's `nodeStop`); a node killed or crashed is replaced by the next
start, which adopts the live job's VM and reaps any other; a node that never
comes back leaves a VM whose runtime stops the job at its own expiry backstop
and exits, after which the guest launcher powers the VM off 10 minutes later
if the host sent no powerdown (the host normally acknowledges within a
second, so the grace only covers a node restart during the finish). A VM
therefore never outlives the job's deadline by more than the runtime's
2-minute expiry backstop, its 30-minute bound on sending the final status
(Phase 0b) and the 10-minute grace, about 42 minutes, whoever spawned it. Option 2 stays a possible hardening for hosts that run the node natively,
but it is not needed for correctness.

## Phases

### Phase 0: node-side runtime-environment port (refactor, no behaviour change)

Gap 1 of the 2026-10-23 gap analysis. Container nodes must behave exactly as
today; this is what makes the VM a second implementation rather than a rewrite
of `JobRuntimeSession`.

- New `src/NodeManager/node/job/JobRuntimeEnvironment.ts`: the port
  `JobRuntimeEnvironment` = `start(job, dir, kind, console)`, `has(job)`,
  `isOutdated?(job)`, `wait(job, result)` → `{exitCode} | undefined`
  (`result` resolves once the status carries the result), `restart?(job)`
  (absent where a runtime is never restarted), `remove(job)`, `url(job)`,
  `prepare()` (today's image pull), `sweep(liveJob)` (today's
  `removeOrphanedJobContainers`), `cacheSnapshot()` and `writeBackCache(dir,
  job)` (the node's records where the runtime shares the cache, none
  otherwise).
- `ContainerJobRuntime` = the `*JobRuntime*` methods moved out of
  `src/NodeManager/provider/Provider.ts` verbatim (plus
  `removeOrphanedJobRuntimeVolumes` and the `jobRuntimeUrl` cache). `Provider`
  keeps the API frpc proxy only.
- `JobRuntimeSession`, `JobHandler`, `Benchmark`, `nosana node run` and
  `Node.setup/pullJobRuntimeImage` take the port; `Node.ts` and
  `src/cli/commands/run/action.ts` build the container one.
- Tests: the existing node + package suites stay green (505 node + 266 pkg
  as of 2026-10-23); `jobRuntimeSidecar.spec.ts` moves with the code.
- Ship: can go to prd unnoticed; it is pure wiring.

### Phase 0b: the status over the socket, like for like

The runtime stops writing `status.json` and reports its status to the node
instead, the same way in a container and in a VM, so the VM needs no second
channel:

- `@nosana/job-runtime/host` contract: `JOB_RUNTIME_HOST_PATHS.status` =
  `PUT /status` with a `JobRuntimeStatus` body; the node checks its shape
  (`isReadableStatus` moves there) and writes the job dir's `status.json`
  atomically. `JOB_RUNTIME_FILES.status` is now node-written;
  `JobRuntimeSession.status` reads it as before. The node's status body
  limit stays at 256 MiB for an inline run's `result.state`.
- Runtime (`runJob.ts`): `reportNow` sends through `HostClient` (1 s
  throttle kept); `refuseSeed` sends too. The final status, the one with
  `result`, is retried until it lands, bounded at 30 minutes, after which
  the runtime exits all the same (the node then pins the outcome from the
  last status it has, or an unstarted result): a node restart during the
  finish loses nothing, and a node that never comes back cannot pin a
  sidecar, or a VM, forever.
- Compatibility: a node taking over a sidecar of the previous release reads
  the file that sidecar still writes (the takeover replaces it anyway);
  a newer sidecar never meets an older node, since the node starts its own.
- `docs/job-runtime-sidecar.md` updated: the socket gains `PUT /status`,
  the job dir's `status.json` comes from the node.
- Tests: `JobRuntimeHost`, `HostClient`, `runJob` and the session specs;
  the sidecar restart tests of 2026-10-23 re-run on a Linux box (kill the
  node mid-job, during the finish; kill the sidecar; node down past expiry).
- Ship to prd with Phase 0: container behaviour is the same from the
  outside, and the VM work then has nothing to add on this side.

### Phase 1: `packages/vm-orchestrator` (host side, no node wiring yet)

Port from VM-POC into a workspace package `@nosana/vm-orchestrator` (deps:
`@nosana/common` only):

- Keep: `QemuHypervisor.ts` without its confidential branches,
  `buildQemuArgs.ts` likewise, `QmpClient.ts`, `CidRegistry.ts`, `VmSpec.ts`
  (minus the `VmRunArgs` input: the spec is built from node config, not from
  a job op), `VmStateManager.ts` reduced to "serial console → log file in the
  workdir", `util.ts`, `vmImageResolver.ts` + a new
  `sweepVmImageCache(cacheDir, keep, workRoot)` that spares images backing
  a live overlay and takes the per-image lock.
- `buildCloudInit.ts`: one mode only, "write the job dir": `seed.json` and
  `runtime.env` (the sidecar env table from `docs/job-runtime-sidecar.md`
  plus `JOB_RUNTIME_IMAGE`, `HOST_VSOCK_PORT`, `GPU_POWER_LIMIT`) under
  `/var/lib/nosana/host`.
- `QemuHypervisor`: detached spawn of QEMU and the one socat bridge (the
  host→guest control bridge and its port 8500 go); `boot` returns a
  serialisable `VmRecord` (`workdir`, `qemuPid`, `bridgePid`, `cid`,
  `hostPort`, `apiHostPort`, `imagePath`) the node stores in its database, and `attach(record)`
  reconnects QMP, re-spawns dead bridges and returns a `VmInstance`.
  VM-POC's workdir owner manifest and its host-wide stale-workdir sweep go:
  each node reaps its own VMs from its records (below), and the CID
  registry's dead-owner takeover already covers the host-global lock.
- Drop: `VmOrchestrator.ts`, `EngineControlClient.ts`, `AuthSigningServer.ts`,
  `VmReverseProxy.ts`, and all of `contracts` and `vm-service`.
- Node side, same phase: VM-POC's `vmHostConfig.ts` (now
  `src/NodeManager/provider/vmHost/`) without
  the SEV detection, and the CLI options `--vm`, `--cores`, `--ram`, `--disk`,
  `--gpu-power-limit` on `start` and `run`.
- Tests: port the `vm-orchestrator` specs and `vmHostConfig.spec.ts`,
  dropping what covered the removed pieces; add detach/attach and sweep specs
  with the injected spawn/pid seams.

### Phase 2: `VmJobRuntime` (the port's second implementation)

`src/NodeManager/node/job/VmJobRuntime.ts` over `Hypervisor` + the image
resolver:

- `prepare()`: resolve `GOLDEN_VM_IMAGE`, then sweep the cache.
- `start(job, dir, kind, console)`: the node's vCPUs and memory as the spec,
  workdir `<data dir>/vms/nosana-vm-<job>`, overlay, cloud-init seed from the
  job dir's `seed.json` plus the env, allocate the host vsock port and the API
  hostfwd port, spawn the host `socat` for `host.sock`, boot, and store the
  `VmRecord` under the job in `NodeRepository` (new `vms` section of the
  database, beside the image/volume/container records). `console:
  'entries'` is a later nicety (serial carries text).
- `wait(job)`: resolves when the node has received a status carrying
  `result` (the session's status file, written by `JobRuntimeHost`; the
  session passes the host's status events to the environment), then ACPI
  powerdown, `shutdownGraceMs`, destroy with the GPU-reap wait; or when QEMU
  exits first (→ `{exitCode: 1}`). No startup or unreachable grace timers:
  a guest that never reports runs into the job's expiry, where the node's
  `/stop` goes unanswered, `STOP_GRACE_MS` passes, and the job is finished on
  what the node has and the VM destroyed.
- `restart(job)`: none, by decision. The workload runs in a container inside
  the guest and cannot bring the VM down, so a VM that stopped before its
  result is the job's end: `wait` answers `{exitCode: 1}`, the session gives
  up at once (`MAX_RUNTIME_RESTARTS` is 0 for a VM) and the job is finished
  on the last status cached, else an outcome-only pin.
- `remove(job)`: destroy if still there, remove workdir, release CID
  and GPU, sweep the image cache. Leaving the VM behind on a node exit is the
  default of the detached spawn; `release()` needs nothing extra.
- `has`/`attach`: a `VmRecord` for the job in the database and QEMU alive
  (pid up, command line names the workdir) → attach; a record with a dead
  QEMU → exited, finished on the cached status. The record is removed with
  the VM in `remove`.
- `url(job)`: the API hostfwd port from the database record.
- `sweep(liveJob)`: every `VmRecord` in the database but `liveJob`'s is
  destroyed (kill if alive, workdir removed, CID and GPU released, record
  deleted); then any `nosana-vm-*` workdir under the work root with no record
  and no live QEMU naming it is removed. Run from `Node.setup`, so the node
  that comes back after a crash reaps its own leftovers first.
- `cacheSnapshot()` is empty and `writeBackCache` does nothing: the seed
  carries no records, and none come back.
- Tests: unit, with a fake `Hypervisor` and a fake status server over a unix
  socket; the session and job-handler specs run against both implementations.

### Phase 3: golden image (`images/golden-vm` on main)

- Base stage kept: `00-base`, `10-docker`, `20-nvidia`, containers slice +
  memory budget oneshot, nvidia runtime default, socat. Keep the two-stage
  cache and the pinned base image. No `cc-ready`, no `sev-guest`.
- Engine stage replaced by a launcher stage: **no Node.js, no repo tarball,
  no ts-node**. `30-nosana-launcher.sh` pre-pulls a baseline
  `nosana/job-runtime` tag (for the layer cache), the frpc image and the
  resource-manager image, and installs two units, both gated on
  `/var/lib/nosana/host/seed.json`:
  - `nosana-host-bridge.service`: the reverse socat for `host.sock`, port
    from `runtime.env`.
  - `nosana-job-runtime.service`: creates `NOSANA_GATEWAY`, applies the GPU
    power cap, `docker pull $JOB_RUNTIME_IMAGE`, then `docker run --name
    job-runtime-<job> --pid=host --gpus all --network NOSANA_GATEWAY
    --network-alias job-runtime-<job> --env-file runtime.env -v
    /var/lib/nosana/host:/nosana-host -v job-runtime-<job>:/nosana-job-runtime
    -v /var/run/docker.sock:/var/run/docker.sock:ro` with the sidecar's
    security options (cap-drop ALL, no-new-privileges, pids-limit); when the
    container exits, wait 10 minutes for the host's powerdown, then
    `poweroff`. `OOMScoreAdjust=-1000`, `MemoryMin` as today.
- `publish.sh` rewrites `.env` `GOLDEN_VM_IMAGE` instead of the presets.
- Still to port on the runtime side for parity with VM-POC's guest: the OOM
  kill reporting (`watchOomKills` in `@nosana/container-orchestrator` +
  `ContainerStateManager`, exit error `container-oom-killed`); main does not
  have it. Separate ticket, needed before the first real job.
- Verify in a VM by hand (`images/golden-vm/test/RUNBOOK.md` updated): boot
  with a hand-written seed and a stub host behind the bridge, see the pull,
  the `PUT /status` calls arrive, a GPU job's `nvidia-smi` in the container,
  the final status with `result`, the self-powerdown after the grace.

### Phase 4: node wiring, benchmark, `node run --vm`

- `Node.ts` and `run/action.ts`: `--vm` selects `VmJobRuntime`
  (`readVmHostConfig` + `new QemuHypervisor(...)`); without it, container.
- `Node.pullJobRuntimeImage` → `environment.prepare()`; `Node.setup` →
  `environment.sweep(liveJob)` + `removeLeftoverJobs`. The resource resync
  and market pre-pulls stay (the node's own docker still runs its API proxy).
- Benchmarks run in the VM through the same `JobRuntimeSession` (inline seed
  in `seed.json`, `result.state` in the final status), so market admission
  measures the guest. `nosana node run --vm` tails the serial log file in
  place of `docker logs`.
- HealthHandler/ApiHandler keep their docker checks: a VM node still runs
  docker for its API proxy.
- Tests: `liveJobStartup.spec.ts` + `jobLifecycle.spec.ts` parametrised over
  both environments; a devnet job end to end on a VFIO-capable box.

### Phase 5: restart, update and dangling-VM semantics

Test plan, same shape as the sidecar's (all PASSED for containers on
2026-10-23): (A) `kill -9` the node mid-VM → the new node attaches by
its database record, the job finishes and submits; (B) kill QEMU → the
node treats the job as over and finishes on the cached status; (C) `auto-update/seed.compose.yml` is container-only
(the wrapper image cannot host QEMU), so run the wrapper natively with a
devnet job on a `--vm` node: the update installs mid-job, the node leaves at
the wait, the new node attaches, the VM runs out on the old base, the sweep
removes the old base, the next job boots the bumped `GOLDEN_VM_IMAGE` and
pulls the bumped `JOB_RUNTIME_IMAGE`; (D) node down past expiry →
`attachExpired` stops the VM job through `host.sock` and submits; (E) kill
the node and never restart it → the runtime stops the job at its backstop,
gives up sending the final status after 30 minutes, the guest powers off 10
minutes after the container exits, the GPU is free.

### Phase 6: real hardware

The CC fleet runs `--cvm`, so it is not a target of this stage; rollout
there comes with the confidential stage. This stage is validated on a
VFIO-capable plain host (the box the June 2026 RTX 3070 passthrough ran on,
or one node of the fleet taken out of `--cvm`, if Matthew wants). The
launcher changes that do apply later: `--config` on the RAID replaces `TMPDIR`, and
the warm script goes (the node warms itself before the job loop).

## Decisions

Confirmed by Matthew on 2026-10-27:

1. The runtime in the guest is the sidecar Docker image, **pulled at VM boot
   from the tag the node names** (not baked), so the golden image is base
   only and rebuilt rarely. Cost accepted: a registry outage fails a VM job
   at start, where a container node would have had the image cached; the
   baseline pre-pull keeps the usual pull to the changed layers.
2. Raw `vm/run`/`cvm/run` poster ops are dropped for now.
3. Confidential VMs are a separate later stage; nothing here prepares for them.
4. Process ownership: detached spawn, the VM recorded in the node's
   `db.json` for the reattach, guest self-powerdown as the bound.
5. A VM is never restarted: the workload cannot kill the VM from inside its
   container, so a stopped VM is the end of that job.

6. The status goes over the socket, `PUT /status`, in a container and in a
   VM alike (Phase 0b); no second channel in the guest.
7. Shared image cache across co-tenants; the sweep deletes an image only when
   it is not the configured one and no overlay on the host backs it.
8. The golden image is built and published by hand on a KVM box with
   `build.sh` and `publish.sh`, and the `.env` bump committed; a CI job can
   come when a KVM runner exists. It is needed only when the base changes.

Nothing is open.

## Known costs and leftovers

- Every VM job cold-pulls its workload images and downloads its resources:
  the guest cache dies with the overlay (as in VM-POC). A persistent
  per-project cache disk is a later project.
- Job expiry in a VM: the node's `ExpiryHandler` + `host.sock /stop` work
  unchanged; the runtime's own backstop runs in the guest.
- Gap 3 (lift the host contract into a zero-dep package) is not needed for
  this design: the VM side uses `@nosana/job-runtime/host` for the constants
  only, and the guest runs the package as an image.
- Gap 5's container-isms stay: a VM node still has docker.
