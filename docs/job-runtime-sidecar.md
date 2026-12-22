# Job Runtime Sidecar

Each job runs in its own **job runtime sidecar**: a container beside the
node that resolves the job, pulls its images and downloads its resources, runs
its operations, serves its job API, pins its result and exits. The node starts
it with the job's address and nothing else, the way a confidential VM is booted
with only its job's address: the node never sees the job's definition or its
result, only the hash it submits onchain.

The node is the onchain harness: it claims the job, watches it onchain, stops it
(expiry, a stop onchain, the node quitting), waits for the sidecar to exit and
finishes the job with the result's hash. The two meet in the job's directory:
the node writes the sidecar's seed there (its copy of the cache records, an
inline run's definition), the sidecar leaves what it changed in the cache
there, and the node serves a unix socket there for what needs it live: its
signature on the job address, the job's stop, and the sidecar's status, which
the node keeps in the directory. Neither needs the other running to get on:
the files and the sidecar's container outlive either process.

Relevant code:

- `packages/job-runtime/src/runtime/runJob.ts`: the job's lifecycle in the sidecar (resolve, validate, run, deliver, pin, send the status); `runtime/RuntimeLog.ts` and `runtime/streams.ts` are its `/log` and `/status` streams.
- `packages/job-runtime/src/host/` (`@nosana/job-runtime/host`): how the node and the sidecar meet. `contract.ts` is the job's directory (its files, the seed, the status) and the socket's routes; `HostClient.ts` is the sidecar's end of the socket, `hostPorts.ts` the signing the logistics take from it.
- `packages/job-runtime/src/resources/` (`@nosana/job-runtime/resources`): the image and resource cache code. The sidecar pulls and downloads with it (`jobResources.ts`, `ImageCache.ts`, `VolumeCache.ts`) on its copy of the node's records (`FileResourceRecords.ts`); the node's `ImageManager` and `VolumeManager` each hold one, and add the market's resources, the resync and the prune around it.
- `src/NodeManager/node/job/JobRuntimeHost.ts`: the node's end of the socket, one per job.
- `src/NodeManager/node/job/jobHandler.ts`: the node's side of the job: start the runtime (or take over the one the job has), wait on it, stop it, finish with its hash.
- `src/NodeManager/node/job/JobRuntimeSession.ts`: one job's runtime from the node's side (its directory, the socket, the sidecar and waiting for it to exit), shared by the job handler, the market benchmark (`node/market/benchmark.ts`) and `nosana node run` (`src/cli/commands/run/action.ts`).
- `src/NodeManager/node/api/jobRuntimeProxy.ts`: the node's job API forwarding to the sidecar.
- `src/NodeManager/node/job/JobRuntimeEnvironment.ts`: where a job's runtime runs, as the session sees it (`start`, `has`, `isOutdated?`, `wait`, `restart?`, `remove`, `url`, `output`, `prepare`, `sweep`, `cacheSnapshot`, `writeBackCache`); `Node.ts` and `nosana node run` choose the implementation (`selectJobRuntimeEnvironment.ts`): this sidecar by default, a VM per job with `--vm` (see [`vm-runtime.md`](vm-runtime.md)).
- `src/NodeManager/node/job/ContainerJobRuntime.ts`: the sidecar container: `start`, `wait`, `restart`, `remove`, `prepare` (the image pull before the job loop) and `sweep`, the sweep by label. `src/NodeManager/provider/Provider.ts` keeps the node's API proxy.
- `packages/job-runtime/src/taskManager/`: the task manager, one job's operation lifecycle, behind three ports (`ports/`: flow repository, orchestration provider, task context) and a runtime config set at boot (`runtimeConfig.ts`).
- `packages/job-runtime/src/provider/`: the container provider, which runs a job's operations as containers (exposed ports and their health checks, SSH sidecars, the GPU block of their stats) behind ports for the flow records, the image and resource cache and SSH key seeding (`ports.ts`).
- `packages/job-runtime/src/store/FlowStore.ts`: the job's records, kept by the sidecar on its data volume. The node keeps none: its database holds its own info and the image, volume and container records it shares across jobs, and drops the job records older node versions left there.
- `packages/job-runtime/src/logistics/`: how a definition arrives and a result leaves (`logistics` in the job definition).
- `packages/job-runtime/src/api/`: the job API routes and the ports they read through.
- `packages/job-runtime/src/main.ts`: the image's entrypoint; `config.ts` its environment.
- `packages/common/src/jobPhaseLog.ts`: the job-phase log lines, which the node's NodeLog and the sidecar's RuntimeLog both produce.
- `packages/job-runtime/volume-bind/`: the helper the image carries for mounting a cloud volume at any path inside a running job container, and unmounting it (its README says how and why).
- `packages/job-runtime/Dockerfile`: the image.

## A job

1. The node claims the job, makes its directory `<data dir>/jobs/<jobId>`
   (`~/.nosana/jobs/<jobId>` by default), writes the seed there, serves the
   socket there and starts `job-runtime-<jobId>`.
2. The sidecar serves the job API and publishes it with its own frpc, then
   resolves the job onchain with a read-only client (`job.project`, `job.node`,
   `job.ipfsJob`), fetches the definition from IPFS and applies its send
   logistics: `api-listen` waits for the poster's `POST /job-definition` on the
   sidecar's API, `api` fetches it with a header the node signed for the job
   address. It validates the definition, the node's TEE runtime included.
3. It runs the operations. It pulls their images and downloads their remote
   resources itself, into the cache every job on the host shares, on its copy
   of the node's records: a private image another project owns is pulled
   again, a writable or auth-gated resource is locked to the project, a
   download is marked pending until it completes, as the node did. Each record
   it writes goes to `resources.json` as it happens. It creates the
   operations' containers, networks and frpc itself, every one labelled with
   the job and the node.
4. When the operations end, it applies the receive logistics (pinning only the
   outcome when the poster collects the result), pins the result, sends it to
   the node in its last status (`PUT /status`, which the node keeps as
   `status.json`), removes its job API's frpc and exits 0. Its status reads
   `running` until then.
5. The node, waiting for the sidecar to exit, reads the result, submits the
   hash (`complete` for a job stopped onchain, `submitResult` otherwise),
   writes the job's cache changes back to its records, stamped as used then,
   and removes the sidecar, whatever else of the job is left (any container
   labelled `com.nosana.job=<jobId>`), its volume and the job's directory.
   A submit that fails keeps all of that, its result included: the node
   retries as it stops, and the next start takes the exited sidecar over and
   submits from what it wrote, so the job is never run again for it. Only a
   run already closed onchain is cleaned up regardless.

A sidecar that exits before its result (a crash, the runtime restarting it
away) is started again by the node, up to 5 times 5 s apart, and takes the
job up from its data volume, keeping what it already pulled. It has no restart
policy of its own: the node decides.

Taking a job up is from its records (`job.json`) and the operations'
containers, which outlive the sidecar. The flow keeps its start. An operation
recorded over (its `endTime` set) is not run again, and its results read for
the operations after it. Every other operation runs, and the container
provider, finding the operation's container (`<jobId>-<index>`) started, with
its frpc beside it (and a SEV-SNP operation's bridge), follows it on instead
of starting the operation: no pull, no new container, the logs taken up after
the last line recorded, the operation's start kept and its `timeout` counted
from the container's start. A container that exited meanwhile is taken as the
operation's exit. A container created but never started, or with its frpc or
bridge gone, is removed with whatever else is left under the operation's
names, and the operation is started again.

A stop goes the other way: the node answers the sidecar's `GET /stop` with the
reason (`expired`, `stopped`, `quit`), the sidecar stops the task manager with
it and ends as usual; the node waits up to 5 minutes for it to exit.

Expiry is the node's: its `ExpiryHandler` follows the run's start plus the
job's timeout, extensions included. As a backstop for a node that is down at
the deadline, an onchain job's sidecar reads the job again 2 minutes after it
(`timeStart` + `timeout`) and stops it itself: as expired, or as stopped when
the job is already over onchain. An extension moves its deadline, and a read
that fails is tried again a minute later, never taken for an expiry. Inline
runs, and a job not yet running onchain, have no backstop. A poster's
`POST /stop` on the sidecar's API ends the job there and then, as an expiry
would, and the node submits once the sidecar exits.

SIGTERM is not a stop: it is the runtime going away (a daemon restart, a host
shutdown). The sidecar exits at once without ending the job, and resumes it
when it is started again.

When the node has no hash (the sidecar never started, or could not pin), it
pins the outcome alone (status, times, errors; no op results or logs) from the
last status the sidecar sent.

## The job's directory

`<data dir>/jobs/<jobId>`, bound into the sidecar at `/nosana-host`, mode `0777`:
the sidecar writes there as root with every capability dropped, which cannot
override a directory's permissions.

| File | From | What |
| --- | --- | --- |
| `seed.json` | node | Written before the sidecar starts: the node's image and volume records and the market's images and volumes (keys only, no credentials), and an inline run's definition. |
| `status.json` | node | The job's status as the sidecar sent it over the socket (`PUT /status`), at most once a second while it runs. The one carrying `result` (`{ipfsHash}`, `{error}`, or an inline run's `{state}`) is the last. |
| `resources.json` | sidecar | Every cache record the job wrote, whole, and `null` for each volume record it deleted, written as it happens: the node learns of every volume the job made however the job ends. |
| `host.sock` | node | The socket. |

Each file is written to a file beside it and renamed over it, so neither side
reads half of one.

`seed.json` and `resources.json` carry a `version` (`host/contract.ts`). A
reader takes any version up to its own and refuses a newer one: a node keeps
reading what an older sidecar wrote, since it may take over a sidecar it
outlived through an update.

- A sidecar given a seed newer than it reads writes a final status whose
  `result.error` says so and exits 1; the node does not start it again, and
  pins an outcome-only result carrying the reason.
- A node given cache changes newer than it reads skips them whole, logged,
  never half applied.
- `status.json` has no version: the node checks the shape of the few fields
  it reads, as it receives a status (one it cannot read is answered 400 and
  not kept) and as it reads the file; a status it cannot read counts as none
  (it pins the outcome itself).

A sidecar of the previous release wrote `status.json` itself, through the
bind mount, instead of sending it. A node that takes such a sidecar over
reads that file as it reads its own, and replaces it with its own image if
it is still running (see Node restarts). A newer sidecar never meets an older
node: the node starts its own.

## The socket

Served by the node, called only by the sidecar, and about the one job it was
made for: nothing a request carries can point it at another job.

| Route | What |
| --- | --- |
| `GET /sign-auth` | An authorization header the node wallet signed for the job address (time included), for the logistics: a private definition from the deployment manager, the result back to it. Takes no input. |
| `GET /stop` | Held open until the node stops the job; answers `{reason}`, at once once it has. |
| `PUT /status` | The sidecar's status (`JobRuntimeStatus`, JSON, up to 256 MiB for an inline run's `result.state`). The node checks its shape and writes it to `status.json`; answers 204, or 400 to a status it cannot read. |

The sidecar retries what cannot reach the node (up to 10 minutes per request,
for as long as it takes for `/stop`), so it waits out a node restart. Its
statuses go one at a time, only the latest waiting behind the one in flight:
one while the job runs is tried a few times, for up to a minute, and then
dropped, as the next carries the job's state anyway. The last, carrying the result, is tried for
up to 30 minutes; past that the sidecar exits all the same, and the node pins
the outcome from the last status it has.

## Node restarts

A node process can go while its job runs (an update, a lost API proxy, a
crash) and the job carries on in its sidecar. The next process:

- **requests no market**: it reads the node's run account first, and with a
  job still running goes straight to it. The host manager could otherwise
  answer with a benchmark, which would run next to the job on its GPU. A run
  that can't be read is read again, then fails the start rather than pass for
  no run. A run for the job the node last submitted (kept in its database) is
  passed over: an RPC lagging behind can still answer it, and taking it would
  run the job again.
- **spares the job's sidecar** in its resync. It expires nothing in the cache
  and fetches none of the market's resources while the job runs: the sidecar
  has the cache to itself until its changes come back. Everything else this
  node's sidecars left (by the `com.nosana.node` label) goes, and so do the
  directories of other jobs under `jobs/`, their cache changes written back
  first.
- **takes over** instead of starting a sidecar: with `job-runtime-<jobId>`
  still there, running or exited, it serves the socket again and waits for it
  as it would have; one that finished meanwhile is finished from what it
  wrote.
- **replaces a sidecar on an older image**: a node updated mid-job (see
  `docs/auto-update.md`) usually brings a new `JOB_RUNTIME_IMAGE`, pulled
  before the job loop. A sidecar still running on another image than that one
  (by image id, so a re-pushed tag counts) is removed and started again from
  the node's image, on the same data volume and job directory; the new sidecar
  takes the job up from its records and the operations' containers, which run
  on untouched (see A job). The socket is served before the swap, so the new
  sidecar's first requests find it. An image the node could not pull is no reason to swap: the sidecar runs
  on as it is, as it does when the swap fails. An exited sidecar is finished
  from what it wrote, and one for a job that expired meanwhile is stopped as
  it is.
- **trusts only a 404** for a sidecar being gone: any other runtime error (a
  daemon still coming up, a dropped connection) is retried every 5 s, for
  about 2 minutes when looking the sidecar up at start, and for as long as it
  takes while waiting on it, since taking it for gone would remove a running
  sidecar.
- **stops a job that expired meanwhile** through its sidecar, which ends it as
  for any expiry, and submits its result.

Only the node quitting (SIGINT/SIGTERM) quits the job. A benchmark or a
`nosana node run` is not taken over: its sidecar goes with the next resync.

## What it serves

The whole job API, at `https://<jobId>.<FRP_SERVER_ADDRESS>`, flat (`/ops`) and
under `/job/<jobId>` (`/job/<jobId>/ops`), with the node's authentication: the
engine routes (`/info`, `/ops`, `/group/...`, `/results`, `/job-definition`,
`/endpoints`, `/stop`) and the runtime routes (`/stats`, `/stats/stream`,
`/ssh/*`), and the WS paths `/log`, `/flog`, `/status` and `/terminal`.
`GET /` answers the job address, unauthenticated.

- `/stats` carries a `gpu` block on GPU containers: one reading per 5 s shared by
  every container of the job, one `nvidia-smi --query-gpu` run for the
  per-device totals, every device reported in whole. The container's own share
  (its GPU processes, mapped to it through the host pid namespace) is not
  attributed: that needs the sidecar to run with `--pid=host`, which a rootless
  or user-namespaced runtime refuses (crun: ``mount `proc` to `proc`: operation
  not permitted``), and a sidecar that cannot start is worse than an
  overestimate on a shared device. The node does not ask the runtime for a GPU
  for the sidecar, so the block is there only where the runtime mounts
  `nvidia-smi` into it regardless (NVIDIA as docker's default runtime, through
  the image's `NVIDIA_VISIBLE_DEVICES`).
- `/log` streams the job's phases (pulls and their progress, resource downloads,
  containers, workload stdout, the sidecar's own phases) in the node's frames,
  and `/status` the flow's status. `/endpoints` reports a service `ONLINE` once
  an exposed port's startup health check passed.
- The job's SSH keys live in the sidecar's records and reach its operations'
  SSH sidecars from there.
- `POST /job-definition` sets the job's definition on the job API — both
  delivering the initial definition while waiting in `api-listen` mode and
  replacing a running job's definition mid-job (never routed through a
  node-side bridge, so confidential VMs keep the definition off the host). The
  new definition is validated before active containers are stopped, and an
  accepted update is kept in the sidecar's records until it is swapped in, so
  a sidecar that restarts mid-teardown still applies it; remote resource
  volumes, job volumes, and private images stay in place for reuse until the
  job finishes; the job's SSH keys carry over, changed only where the update
  changed `ssh.public_keys`: a key the new definition drops is removed and one
  it adds is granted without expiry, while keys granted through the SSH routes
  (which keep working across the update), their expiries and revocations stay
  as they are, and an update whose keys would push the job over its SSH key
  limits is refused with a 400; each replaced revision is kept, in
  chronological order, on `Flow.revisions` with its definition and its
  `opStates` (original IDs), while `FlowState.opStates` holds the current
  revision's; the result and `/info` report the replaced revisions' op states,
  not their definitions, under `revisions`. A stop (expiry, a stop onchain, the
  node quitting) that lands while an update is tearing the old revision down
  ends the job as that stop would have, without starting the new revision.

## The node's job API

The node keeps serving its job API at `https://<nodeAddress>.<frp server>/job/<jobId>/...`
and forwards a running job's to its sidecar
(`src/NodeManager/node/api/jobRuntimeProxy.ts`), reached at its address on
`NOSANA_GATEWAY`, which a node in its container and one on the host both reach:

- every `/job/<jobId>/*` HTTP route, request and answer streamed as they are (an
  SSE answer stays open), before the node parses the body or checks the
  signature: the sidecar checks the job owner's signature itself. Answers carry
  `Deprecation` and `Link: <https://<jobId>.<frp server>/...>; rel="successor-version"`.
  A sidecar that does not answer is a 503.
- the WS paths `/log`, `/flog` and `/terminal` for the job: from the first frame
  on, the connection is piped to the sidecar's, frames that arrive while that
  is decided included.

`/status` stays the node's: it streams the node's own progress through the job
(claimed, started, finishing), which the sidecar does not know, and so does
`/log` for a job the node is not running. Any other job route answers 404
(`/flog` and `/terminal` close with 1008): the node runs no job itself.

A WS client that subscribes as soon as the run is onchain may be early: for a
job this node has claimed, the node waits up to 30 s for its runtime to start
before refusing.

## Inline runs

The node's market benchmark and `nosana node run` have no job onchain. They run
in a sidecar too (`JOB_KIND=inline`, through `JobRuntimeSession` like an onchain
job), with these differences:

- The definition is in the seed (with the project and host to run it as: the
  node's own address), so a run's secrets stay out of the container's
  environment. No logistics apply.
- There is no poster: no job API is served or published, and no chain client
  is made.
- Nothing is pinned: the last status carries the whole flow state
  (`result.state`), which the benchmark sends the host manager and
  `nosana node run` prints. It is the node's own data, hardware figures
  included.
- `nosana node run` renders the sidecar's job log with the node's spinners
  and progress bars: it starts the sidecar with an `entries` console, on
  which each job-log entry is a JSON line marked with `\u001e`, and hands
  those to its console logger; other lines it prints as they are. The
  benchmark's progress comes from the statuses its sidecar sends.

## What the node starts

**`job-runtime-<jobId>`** from `JOB_RUNTIME_IMAGE`, tracked like any job
container:

- As the image's unprivileged user (`node`, uid 1000), never root, with the
  runtime socket's group added so it can use the socket. The node opens a
  socket that is root's alone (podman's) to its group first; where the socket
  can be neither read nor changed the sidecar runs as root, with a warning,
  rather than not at all.
- The runtime socket mounted read-only at `/var/run/docker.sock`
  (`/run/podman/podman.sock` on podman), the same mount the SSH sidecar uses. A
  read-only mount still allows API calls over the socket.
- Named volume `job-runtime-<jobId>` at `/nosana-job-runtime`: the job's records
  (`job.json`), so a sidecar that is recreated takes the job up from them. A
  new volume takes the user's ownership from the image's mount point; one a
  previous sidecar left (possibly one that ran as root) is chowned first by a
  one-shot `job-runtime-<jobId>-chown` container on the same image.
- The job's directory bound at `/nosana-host`.
- On `NOSANA_GATEWAY` with alias `job-runtime-<jobId>`; no restart policy (the
  node starts it again, and starts a new one on the same volume when the
  container is gone, up to 5 times); every capability dropped but the four
  volume-bind takes through its file capabilities (`VOLUME_BIND_SECURITY` in
  `packages/job-runtime/src/host/volumeBindAccess.ts`), the host's pid
  namespace, no AppArmor or SELinux confinement, a pid limit of 256.
- Labels `com.nosana.job=<jobId>`, `com.nosana.node=<nodeAddress>`,
  `com.nosana.service=job-runtime`.

Everything the sidecar starts carries `com.nosana.job=<jobId>` and
`com.nosana.node=<nodeAddress>`, its resource downloads included. It starts
**`frpc-job-runtime-<jobId>`** from `FRP_SERVER_IMAGE` itself, publishing
`job-runtime-<jobId>:8080` at `<jobId>.<FRP_SERVER_ADDRESS>`, labelled
`com.nosana.service=job-runtime-frpc` as well.

The first sidecar start after boot deletes the `job-runtime-<jobId>` volumes of
other jobs no container uses, which reclaims the volume of a job the node died
during. A sidecar that cannot be started finishes the job as failed.

Operation containers run under Docker's default seccomp profile without kernel
TLS (CVE-2026-145930) and io_uring (`packages/container-orchestrator/src/seccomp/`).
Podman reads it from `seccomp.json` in the job's directory.

### Sidecar environment (set by the node)

| Variable | Value |
| --- | --- |
| `JOB_ADDRESS` | The job id. |
| `JOB_KIND` | `onchain`, or `inline` for the benchmark and `nosana node run`. |
| `NODE_ADDRESS` | The node's address, for the `com.nosana.node` label. |
| `NOSANA_NETWORK` | The node's network (`mainnet` / `devnet`). |
| `SOLANA_RPC` | The node SDK's RPC endpoint. Not set if the SDK has no connection. |
| `CONTAINER_RUNTIME` | `docker` or `podman`. |
| `DOCKER_SOCKET` | The runtime socket's path inside the container. |
| `GPU` | The GPU devices the node gives its jobs (`--gpu`). |
| `TEE_RUNTIME` | The node's TEE runtime, if it has one. |
| `FRP_SERVER_ADDR`, `FRP_SERVER_PORT`, `FRP_SERVER_IMAGE` | Where exposed ports are published, and the frpc image. |
| `FRP_TOKEN` | The node's signature that it runs the job, without which the frp server refuses its hostnames. |
| `RESOURCE_MANAGER_IMAGE` | The image that downloads remote resources into volumes. |
| `VOLUME_BINDS` | `enabled`: the sidecar was started able to run volume-bind (see `packages/job-runtime/volume-bind/README.md`). Unset, it refuses to mount or unmount volumes in running containers (`501`). |
| `JOB_RUNTIME_CONSOLE`, `FORCE_COLOR` | `entries` and `1`, for `nosana node run` only (see Inline runs); unset, the console is text. |
| `NOSANA_NODE_VERSION` | The node's version (`%%global.version%%`). |
| `JOB_RUNTIME_PORT` | `8080`. |
| `<NAME>` | For each `JOB_RUNTIME_ENV_<NAME>` set on the node: the operator's own settings. They never replace the variables above. |

`JOB_RUNTIME_DATA_DIR` (`/nosana-job-runtime`) and `JOB_RUNTIME_HOST_DIR`
(`/nosana-host`) keep their defaults.

## Build and test

Build the image from the repo root:

```sh
docker build --platform linux/amd64 -f packages/job-runtime/Dockerfile -t nosana/job-runtime:local .
```

The node pulls whatever `JOB_RUNTIME_IMAGE` names at the start of each job
loop, before it requests a market and so before any benchmark (a cached image
needs no registry call). Like `FRP_SERVER_IMAGE` it is set in `.env`. The
`job runtime build` CI job builds the image on every merge request and main
pipeline, into the project's registry. On main, the manual `job runtime
patch`, `minor` and `major` jobs tag that build on Docker Hub with the next
such version after the highest `vX.Y.Z` there, and the matching bump job
commits the version to `.env` on main; that commit's pipeline is the one that
releases. The `sidecar up to date` job holds a main pipeline's release while
what the image is built from changed since `.env` last named one, and warns
on a merge request that a bump is due after the merge. `npm publish dev` on a
merge request names the request's own build, which the manual `job runtime
dev` job it waits on tags `dev-mr<iid>-<sha>`. To run a local build instead,
set `JOB_RUNTIME_IMAGE=nosana/job-runtime:local`; the pull finds it cached.
**A node needs an image built from this change**: an older sidecar image
serves the API only and never runs the job. The node records the image in
its image cache when it pulls it and at every sidecar start, so the resync
between jobs ages a bump's predecessor out like any other unused image.

Passing `--probe` (`docker run --rm --gpus all nosana/job-runtime:local --probe`)
prints the GPU readiness report instead of running a job.

Tests:

```sh
APP_ENV=development DOCKER_CERT_PATH= npx vitest run packages/job-runtime src/NodeManager/node/job src/NodeManager/provider
```

## Caveats

- **Nothing of a job is left on the node once it is over.** The sidecar, and
  its job API with it, goes when the job ends; the node removes its records
  when it submits the result. The result is on IPFS.
- **A node restart can meet an older sidecar.** A job started before an
  update runs in the sidecar image of the version that started it until the
  updated node takes it over and replaces it (see Node restarts), and an
  exited one is read as it is, so the job's directory (its files carry a
  `version`) and the socket's routes have to stay compatible across versions.
- **A sidecar that dies while the node is down stays down** until the node is
  back: it has no restart policy, the node starts it again.
- **A sidecar started again follows the operations' containers by name.** It
  follows an operation's container on only with its frpc (and a SEV-SNP
  operation's bridge) still beside it; with one of them gone, or the container
  created but never started, the operation is started again, which restarts
  that workload. The exposed ports' health checks start over as for a new
  container, and a log line in the same second as the last one recorded may
  be recorded twice or not at all.
- **The socket path must fit a unix socket** (103 bytes): `<data dir>/jobs/<jobId>/host.sock`,
  73 bytes under `/root/.nosana`. A longer `--config` directory fails the job's
  start with a message saying so.
- **The sidecar holds the runtime socket.** The `ro` on the bind protects the
  socket file, not the API behind it, which is the full runtime API, so a
  compromised sidecar is root on the host, the same as the node itself. What
  limits that: every route checks the owner's signature first; the only onchain
  lookup an unauthenticated client can trigger is the sidecar's own job (cached
  30 s); WS frames are capped at 1 MiB; the container runs as an unprivileged
  user with a pid limit, and the image has no setuid binaries. It holds the
  four capabilities volume-bind needs (on Docker only volume-bind does, through
  its file capabilities; Podman gives them to the user's processes too), shares
  the host's pid namespace and runs unconfined so volume-bind can reach job
  containers, which the socket already allows. volume-bind treats the job's
  filesystem as hostile: it takes the volume from its rclone sidecar, resolves
  the target inside the job's root, and only ever removes a mount of the
  volume's own filesystem or a dead FUSE mount (its README says how). Not done: a socket proxy that allows only the calls
  the sidecar makes, and attributing GPU processes to the job's containers (the
  whole device stands in for the job, see `/stats` above).
- **The job's socket and directory are reachable by anyone who can reach the
  node's data directory**: the socket is mode `0666` and the directory `0777`,
  so a sidecar running as another user than the node can use them. Under
  `/root` (the node's container) that is root alone.
