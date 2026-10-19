# Job Runtime Sidecar

Each onchain job gets its own **job runtime sidecar**: a container that serves the
job API's *runtime* routes at its own URL, read straight from the container
runtime. It has no channel to the node. The node keeps serving its full job
API at `https://<nodeAddress>.<frp server>/job/<jobId>/...` exactly as before;
the sidecar is an extra, separate way in.

Relevant code:

- `packages/job-runtime/src/api/`: the job API routes and the ports they read through; `api/runtime/` implements those ports straight from the container runtime socket and `api/gpu/` parses `nvidia-smi` for the stats' GPU block.
- `packages/job-runtime/src/taskManager/`: the task manager, one job's operation lifecycle, behind three ports (`ports/`: flow repository, orchestration provider, task context) and a runtime config set at boot (`runtimeConfig.ts`). The node is one host of it and imports it as `@nosana/job-runtime/taskManager`, which loads none of `api/`; the sidecar image carries it too.
- `packages/job-runtime/src/main.ts`: the image's entrypoint, which reads `config.ts`, wires `api/` over the socket and serves it with `server.ts`; `chain.ts` is the onchain job lookup the auth needs.
- `packages/job-runtime/Dockerfile`: the image.
- `packages/container-orchestrator`: the Docker/Podman orchestrators and labels, shared with the node (the sidecar lists containers through the Docker one, which podman's socket answers too).
- `src/NodeManager/provider/Provider.ts`: `startJobRuntimeSidecar` / `stopJobRuntimeSidecar`.
- `packages/job-runtime/src/taskManager/TaskManager.ts`: where those two are called.

## What it serves

Only the runtime route group:

| Route | What |
| --- | --- |
| `GET /stats`, `GET /stats/stream` | Sampled container stats per operation (24 h buffer), plus a `gpu` block on GPU containers. |
| WS `/flog` | Container stdout/stderr per operation, with history replay (newest 5000 lines, `since`/`limit`). Group filters use the `com.nosana.group` label the node stamps on operation containers; a container without it counts as its own group. |
| WS `/terminal` | An interactive shell in a job container, authorized by a wallet-signed terminal grant. |
| `POST /ssh/authorize`, `GET /ssh/keys`, `DELETE /ssh/keys` | SSH key management for the job's SSH sidecars. |
| `GET /` | The job address (liveness). |

The routes answer both flat (`/stats`) and under `/job/<jobId>` (`/job/<jobId>/stats`),
with the same authentication as the node's routes. The engine routes (`/info`,
`/ops`, `/group/...`, `/results`, `/job-definition`, `/endpoints`, `/stop`) and
the WS paths `/log` and `/status` exist only on the node; the sidecar returns
404 for them (or closes the WS with 3003).

## URL

```
https://<jobId>.<FRP_SERVER_ADDRESS>
```

For example `https://<jobId>.node.k8s.prd.nos.ci/stats`.

## What the node starts

When a job handler flow starts (`TaskManager.start()`, after the operations are
marked pending), the node runs two containers. Both are tracked, so a resync
reaps them like any job container:

1. **`job-runtime-<jobId>`** from `JOB_RUNTIME_IMAGE`
   - `--pid=host`, plus GPU access when any of the job's `container/run` ops
     (or `global`) sets `gpu`, to map GPU processes to the job's containers. A
     job without GPU ops gets a sidecar without GPU stats. GPU stats are one
     reading per 5 s shared by every container of the job: two `nvidia-smi`
     runs in parallel (`--query-gpu` for the per-device totals, `pmon -c 1
     -s um` for each GPU process's sm% and framebuffer MiB), then each GPU
     pid is walked up to the container's init pid by reading `/proc/<pid>/status`
     (host pids, thanks to `--pid=host`); the host's process list is never
     enumerated. A device on which the driver reports no per-process figure
     falls back to the device-wide figure.
   - The runtime socket mounted read-only at `/var/run/docker.sock`
     (`/run/podman/podman.sock` on podman), the same mount the SSH sidecar
     uses. A read-only mount still allows API calls over the socket.
   - Named volume `job-runtime-<jobId>` at `/nosana-job-runtime`, which holds the SSH
     key store. It is kept when a resumed flow recreates the container.
   - On `NOSANA_GATEWAY` with alias `job-runtime-<jobId>`; restart `on-failure`;
     `AUDIT_WRITE`, `MKNOD` and `NET_RAW` dropped.
   - Labels `com.nosana.job=<jobId>`, `com.nosana.service=job-runtime`.
2. **`frpc-job-runtime-<jobId>`** from `FRP_SERVER_IMAGE`, which publishes
   `job-runtime-<jobId>:8080` at `<jobId>.<FRP_SERVER_ADDRESS>`. It has labels
   `com.nosana.job=<jobId>` and `com.nosana.service=job-runtime-frpc`.

Both containers are removed, along with the volume, when the flow ends: from
`start()`'s final cleanup and again from `stop()`. The first sidecar start after
boot also deletes any `job-runtime-<jobId>` volume whose job is no longer
registered and that no container uses, which reclaims the volume of a job the
node died during.

Starting the sidecar is best effort. A failure is reported to the host manager
(`jobRuntimeSidecarStart`, `jobRuntimeSidecarStop` for the cleanup) the way the
node reports its other best-effort failures, the provider's logging proxy keeps
the error entry, and the job runs on without the sidecar. The node skips it when:

- `JOB_RUNTIME_IMAGE` is not in the local image store. The node pulls it before
  each job loop, never at sidecar start, so a node whose pull failed starts its
  ops without waiting on a registry;
- the flow is not an onchain job. Only the job handler registers flows in the
  `TaskManagerRegistry`, so market benchmarks and `nosana node run` get no
  sidecar.

### Sidecar environment (set by the node)

| Variable | Value |
| --- | --- |
| `JOB_ADDRESS` | The job id. |
| `NOSANA_NETWORK` | The node's network (`mainnet` / `devnet`). |
| `SOLANA_RPC` | The node SDK's RPC endpoint (`sdk.solana.connection.rpcEndpoint`). Not set if the SDK has no connection. |
| `NODE_ADDRESS` | The node wallet address; terminal grants must name it. |
| `DOCKER_SOCKET` | The socket path inside the container. |
| `JOB_RUNTIME_PORT` | `8080`. |

`JOB_RUNTIME_DATA_DIR` keeps its default of `/nosana-job-runtime`.

## Build and test

Build the image from the repo root:

```sh
docker build --platform linux/amd64 -f packages/job-runtime/Dockerfile -t nosana/job-runtime:local .
```

The node pulls whatever `JOB_RUNTIME_IMAGE` names before each job loop (a
cached image needs no registry call). Like `FRP_SERVER_IMAGE` it is set in
`.env`. The manual `job runtime patch`, `minor` and
`major` CI jobs push `nosana/job-runtime:<short sha>` and tag it with the next
such version after the highest `vX.Y.Z` on Docker Hub. The matching bump job
then commits that version to `.env` on the branch it ran for. To run a local
build instead, set `JOB_RUNTIME_IMAGE=nosana/job-runtime:local`; the pull finds
it cached.

Run it by hand against a running job:

```sh
docker run --rm --gpus all --pid=host \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e JOB_ADDRESS=<jobId> -e NOSANA_NETWORK=mainnet -p 8080:8080 \
  nosana/job-runtime:local
curl http://localhost:8080/          # the job address
```

Passing `--probe` (`docker run --rm --gpus all --pid=host nosana/job-runtime:local --probe`)
prints the GPU and host-pid readiness report instead of starting the server.

Tests:

```sh
APP_ENV=development DOCKER_CERT_PATH= npx vitest run packages/job-runtime src/NodeManager/provider/__tests__/jobRuntimeSidecar.spec.ts
```

## Caveats

- **SSH has two writers.** The node's own `/ssh/*` routes and the sidecar's
  both write the job's SSH sidecar key files (`/nosana-ssh/authorized_keys`).
  The sidecar applies its changes on top of what is in the file, so the node's
  keys survive. The node does not know about the sidecar's changes: any write
  from the node's routes replaces the files from the node database, which
  drops every grant made through the sidecar from the SSH sidecars that exist
  then. Those grants stay dropped. An SSH sidecar the node creates later is
  seeded from the node database alone; the sidecar re-applies its changes to
  it on its next discovery pass (every 2 s). Until a later change makes one
  side the only owner, use one API per job for SSH keys.
- **The sidecar holds the runtime socket.** The `ro` on the bind protects the
  socket file, not the API behind it, which is the full runtime API (the
  terminal is an exec, SSH key writes are archive puts), so a compromised
  sidecar is root on the host, the same as the node itself. What limits that:
  every route checks the owner's signature first; the only onchain lookup an
  unauthenticated client can trigger is the sidecar's own job (cached 30 s;
  any other address is refused without a lookup); WS frames are capped at
  1 MiB; the container runs with every capability dropped,
  `no-new-privileges` and a pid limit. It also shares the host pid namespace
  (to map GPU processes to containers) and the GPU. Not done, and worth a
  look before the sidecar reaches production: a socket proxy that allows only
  the calls the sidecar makes, a non-root user in the image, and a way to
  attribute GPU processes without the host pid namespace.
- **No end-of-job signal from the node.** The sidecar's flow status is `init`
  until it sees a job container and `running` from then on. It never reports
  a final status, because the node removes the sidecar when the job ends.
