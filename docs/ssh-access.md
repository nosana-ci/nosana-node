# Interactive Job Access (SSH Sidecar & Web Terminal)

Nosana can open an interactive shell inside a running workload container without
requiring the workload image to include `sshd`, `dropbear`, or any Nosana
software. There are three access paths:

1. **SSH with a key in the job definition** — a public key baked into the job.
2. **SSH with an authorized key** — temporary CLI access or a permanent deployment key.
3. **Web terminal** — a browser terminal streamed over a WebSocket.

Paths 1 and 2 go through the **SSH sidecar**: the per-operation `frpc`
container, which also runs a small Go SSH server (`sshgw`) when SSH is enabled.
Path 3 does not use SSH at all and streams a `docker exec` / `podman exec` PTY
directly from the node.

Both features share one switch:

```sh
NOSANA_SSH_ENABLED=true
```

Both features are enabled by default on mainnet and devnet; setting the
variable to anything but `true` or `1` disables them. Both also require the
node to talk to the container runtime over a **socket** (`RUNTIME` protocol
`socket`); SSH is silently not offered and the web terminal refuses sessions
when the node talks to the runtime over TCP. The `FRP_SERVER_IMAGE` must be an
`nosana/frpc` build that ships `sshgw` (see the
[frps](https://gitlab.com/nosana-ci/apps/platform/frps) repository, `sshgw/`).

Relevant code:

- `src/NodeManager/provider/sshSidecar.ts` — key parsing, key file writes, FRP proxy.
- `src/NodeManager/provider/SshAccessManager.ts` — job-wide effective key set.
- `src/NodeManager/provider/Provider.ts` — sidecar creation in `taskManagerContainerRunOperation`.
- `src/NodeManager/provider/webTerminal.ts` — PTY exec session.
- `src/NodeManager/node/api/routes/post/ssh-authorize.ts` — key management routes.
- `src/NodeManager/node/api/routes/wss/terminal/*` — web-terminal route + auth.
- `src/NodeManager/configs/configs.ts` — feature flag.

## Enable Host Support

Both features are on by default on every network: mainnet enables them through
`.env.prd`, devnet through `.env.dev`. A host env var wins over both files, so
an operator turns them off with `NOSANA_SSH_ENABLED=false` (`docker-run.sh`
forwards the variable). A node still only offers SSH when it reaches the
runtime over a socket.

To test a local sidecar image, build it from a checkout of the frps repository
and point the node at it:

```sh
docker build -f frpc/Dockerfile -t nosana/frpc:local ../frps
FRP_SERVER_IMAGE=nosana/frpc:local NOSANA_SSH_ENABLED=true npm run dev:start -- --network devnet
```

## Sidecar Architecture

Every `container/run` operation already gets an `frpc-<jobId>-<opIndex>`
container when it exposes ports. With SSH enabled the node creates that
sidecar for **every** operation, exposed or not, and:

- Sets `SSH_GATEWAY_ENABLED=1`, `SSHGW_JOB_ID`, `SSHGW_OP_INDEX` and
  `DOCKER_HOST`, and bind-mounts the runtime socket (`/var/run/docker.sock` or
  `/run/podman/podman.sock`, resolved to its host path when the node itself
  runs in a container) so `sshgw` can exec into the workload. From those
  the sidecar's entrypoint publishes `sshgw` itself: a `tcpmux`/`httpconnect`
  proxy named `ssh-<jobId>-<opIndex>` from `127.0.0.1:22` to the public
  hostname `<jobId>-<opIndex>-ssh.<frp-server-addr>`, next to the exposed
  ports on the same frpc connection. It is never part of a deployment
  load-balancer group: a shell has to land on this replica.
- Labels the sidecar `com.nosana.job`, `com.nosana.opIndex` and
  `com.nosana.service=ssh-sidecar`, drops `AUDIT_WRITE`, `MKNOD` and `NET_RAW`,
  limits it to 128 pids and gives it `restart_policy: on-failure`.

Inside the container the entrypoint runs `sshgw` as root and drops `frpc` to an
unprivileged uid whose gid is kept distinct from the socket's group, so a
compromised `frpc` cannot reach the runtime. If either process stops the
container exits and the runtime restarts it. `sshgw` listens on loopback only,
so nothing on the job network can reach it; the FRP tunnel is the only path.

The sidecar lives and dies with its operation: it is created right before the
workload container and removed by the same support-container cleanup that
removes `frpc-<name>` today. Between create and start the node seeds
`/nosana-ssh` with the job's host key and its current `authorized_keys`
(`RunContainerArgs.beforeStart`), so `sshgw` never comes up with a fresh
identity or an empty key file. Nothing about SSH survives a job on the host
except the effective key set and the host key in the node database.

### Keys

The effective key set is **job wide** and lives in the node database, separate
from the original job definition. Keys from the job definition are used only
until the first saved override. The set is written to
`/nosana-ssh/authorized_keys` in every sidecar of the job, started or not,
whenever it changes, and a sidecar created later (a subsequent operation, a resumed flow, a
recreated sidecar) is seeded from it at creation. There is no reload step:
`sshgw` re-reads the file on every authentication attempt.

Permanent and temporary keys share this file. Temporary keys use OpenSSH's
[`expiry-time`](https://man.openbsd.org/sshd.8#expiry-time) option
(`YYYYMMDDHHMMSSZ`), which `sshgw` enforces itself. The file is rewritten in
place; a torn read can only hide a key for an instant, never add one. Public
keys are not secrets; they are shipped as a small tar over the runtime's
`putArchive` endpoint.

### Host key

Each job has **one** ed25519 host key, generated by the node the first time a
sidecar is seeded and stored in the node database (PKCS#8 PEM) until the flow
is deleted. Every sidecar of the job receives it before start, so all of a
job's operations and any recreated sidecar present the same host identity, and
Kit's `StrictHostKeyChecking=accept-new` keeps working across node restarts.

## Container Selection And Labels

Every workload container is labeled with:

```txt
com.nosana.job=<jobId>
com.nosana.op=<opId>
com.nosana.opIndex=<index>
```

The container name follows `<jobId>-<opIndex>`.

`sshgw` is told its single target (`<jobId>-<opIndex>`) at start and re-inspects
it on **every** attach: the job and opIndex labels must match, the name must be
the expected one and the container must be running. Because the sidecar is per
operation there is no operation selector any more; a multi-container job has one
SSH hostname per operation.

The **web terminal** (`webTerminal.ts`) selects by label instead: it lists
running containers carrying `com.nosana.job` and a `com.nosana.op` label (the
exact `op` when the signed grant names one), which keeps the job's sidecars
out of the selection, and requires exactly one match.

## SSH — Option 1: Key In The Job Definition

The job poster adds public keys to the job definition. Preferred shape:

```json
{
  "version": "0.1",
  "type": "container",
  "ssh": {
    "public_keys": [
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... alice@laptop"
    ]
  },
  "ops": [
    {
      "id": "web",
      "type": "container/run",
      "args": { "image": "ubuntu:24.04", "cmd": "sleep infinity" }
    }
  ]
}
```

`ssh.public_keys` is the only field the SDK's job definition validator lets
through, so it is the only one read; duplicates are collapsed.

Keys must be plain OpenSSH public-key lines (algorithm + base64 blob + optional
comment), **not** full `authorized_keys` entries with options. The node:

- Validates the base64 blob and that the embedded algorithm matches the prefix.
- Accepts only `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp{256,384,521}`, and
  the `sk-*@openssh.com` FIDO variants.
- Caps keys at **10** per job and **64 KiB** total. **If either cap is exceeded,
  the entire key set is dropped** (no keys are installed for that job).
- Writes accepted keys with restrictive OpenSSH options: `restrict,pty`.

## SSH — Option 2: Authorize And Manage Keys

All SSH HTTP routes sit behind the node's shared job-owner middleware, like
every other `/job/:jobId/*` route: the standard Nosana
`Authorization: message:signature` header is validated with the SDK against the
job poster looked up on chain. Clients should use Kit's SSH service, which
generates the header through `generateHeaders`. Deployment manager must sign
with the deployment wallet, not the dashboard user's wallet. Do not log headers
or signatures.

### Authorize a key

```http
POST /job/<jobId>/ssh/authorize
Authorization: <message>:<base58-signature>
Content-Type: application/json
```

```json
{
  "sshPublicKey": "ssh-ed25519 AAAAC3... comment",
  "expiresAt": "2026-08-30T12:30:00.000Z"
}
```

`expiresAt` is optional. When supplied it must be a future ISO 8601 UTC timestamp;
there is no five-minute cap. When omitted, access lasts until revocation or job
cleanup. Explicit `null` is invalid.

Success (`201`):

```json
{
  "authorized": true,
  "job": "<jobId>",
  "sshUser": "nosana",
  "expiresAt": "2026-08-30T12:30:00.000Z"
}
```

`expiresAt` is omitted in the response for a permanent key. Adding the same key
again updates its expiry; key identity ignores comments. At most 10 active keys
and 64 KiB of public key data are permitted, including temporary keys.

### List, replace, and revoke

| Method and path | Body | Success (`200`) |
| --- | --- | --- |
| `GET /job/<jobId>/ssh/keys` | none | `{ job, sshUser, keys: [{ sshPublicKey, expiresAt? }] }` |
| `PUT /job/<jobId>/ssh/keys` | `{ publicKeys: string[] }` | `{ job, sshUser, keys: [{ sshPublicKey, expiresAt? }] }` |
| `DELETE /job/<jobId>/ssh/keys` | `{ sshPublicKey: string }` | `{ revoked: true, job, sshUser }` |

PUT replaces all permanent keys while keeping unrelated, unexpired temporary
CLI keys. An empty list clears permanent deployment access. DELETE removes a
specific key, whether permanent or temporary, and is safe to retry. Both stop
new connections; existing SSH sessions remain open until the shell exits or the
operation ends.

Writes are serialized per job. Desired state is saved before it is applied to
the running sidecars. If any sidecar write fails, the request fails; retry, or
the next sidecar creation applies the saved state. A failed response must never
be reported as successful revocation. When no sidecar is running yet (for
example between operations) the request succeeds and only the saved state
changes. Listing returns desired state, not proof the sidecars have applied it.

Errors use `{ error: string }`: invalid input `400`, invalid/missing auth `401`,
missing/ended job `404`, provider unavailable `503`, and sidecar failure `502`.

### Connecting

The SSH user is always `nosana`; the hostname names the job **and** the
operation. `<opIndex>` is the operation's position in the job definition's
`ops` array, so a single-container job uses `0`:

```sh
ssh \
  -o 'ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>' \
  nosana@<jobId>-<opIndex>-ssh.node.k8s.<env>.nos.ci
```

For example, with FRPS/NLB host `node.k8s.dev.nos.ci` and TCPMUX port `5002`:

```sh
ssh -o 'ProxyCommand socat - PROXY:node.k8s.dev.nos.ci:%h:%p,proxyport=5002' \
  nosana@<jobId>-0-ssh.node.k8s.dev.nos.ci
```

After authentication `sshgw` runs `bash` in the workload container, falling
back to `sh`. Only interactive shells with a terminal are accepted: `ssh -T`,
remote commands (`ssh host cmd`), subsystems (`sftp`, `scp`) and every kind of
forwarding are refused.

## Web Terminal

The browser terminal (e.g. xterm.js) does not use SSH. Flow:

```txt
Browser terminal (xterm.js)
        |  WebSocket  (node API server, path frame "/terminal")
        v
Nosana node terminal route
        |  docker/podman exec with a PTY
        v
Running workload container
```

It reuses the node's existing API WebSocket server. The first frame is a JSON
handshake selecting the route and carrying a wallet-signed grant:

```json
{
  "path": "/terminal",
  "body": {
    "jobAddress": "<jobId>",
    "message": "Nosana Terminal Authorization v1\n\njob: <jobId>\nnode: <nodeId>\nexpiresAt: 2026-06-03T23:00:00Z\nop: worker\nnetwork: devnet\naudience: nosana-web-terminal",
    "signature": "<base64-ed25519-signature>",
    "cols": 80,
    "rows": 24
  }
}
```

The node looks the job up on chain (`sdk.jobs.get`) and validates the grant
against the **job poster** (`job.project`):

- `job` and `node` match; `network`/`audience` (`nosana-web-terminal`) match
  when present; `op`, when present, is a safe selector.
- `expiresAt` is in the future and at most **5 minutes** away.
- The signature verifies against the job poster wallet.

The `op` used for container selection comes from the **signed message**, not
from an unsigned body field. `cols`/`rows` are taken from the (unsigned) body
and clamped to `1..1000`.

On success the node opens an interactive PTY exec (`bash`, falling back to `sh`)
and bridges it to the socket:

- **client → node**: JSON text frames `{"type":"stdin","data":"<string>"}` and
  `{"type":"resize","cols":<n>,"rows":<n>}`; raw binary frames are also treated
  as stdin. Input is capped at 64 KiB per frame.
- **node → client**: binary frames carry raw stdout/stderr; a JSON
  `{"type":"exit","code":<n>}` frame is sent on shell exit.
- Failures close the socket: `4001` unauthorized, `1008` bad request, `1011`
  internal error.

The web terminal needs neither the sidecar, SSH keys, nor FRP TCPMUX — only the
shared `NOSANA_SSH_ENABLED` switch and socket access to the runtime.

## Security Model

`sshgw` (in the frps repository) is a purpose-built server on
`golang.org/x/crypto/ssh` rather than a configured `sshd`:

- Public-key authentication is the only method offered; the user name must be
  `nosana` and the key must be in the node-managed file at that moment, with
  its `expiry-time` still in the future. `MaxAuthTries` is 3 and the handshake
  has a 30-second grace period.
- Only `session` channels are accepted, and within them only `pty-req`,
  `window-change` and `shell`. `exec`, `subsystem`, `env`, agent, X11 and TCP
  forwarding are refused, so no forwarding surface exists to disable.
- Every attach re-inspects the fixed target container and logs an accept or
  reject line with the key fingerprint, container, job and operation.
- The runtime socket is reachable only by `sshgw`; `frpc` runs unprivileged in
  the same container, and `sshgw` itself is reachable only over the FRP tunnel
  because it binds loopback. The socket's read-only bind is cosmetic (unix
  sockets cannot be write-protected that way) and is not relied on.

Per-operation sidecars also isolate tenants at the container level: there is no
shared SSH daemon, no dynamic unix users and no cross-job state anywhere.

## Cleanup Behavior

When an operation ends its sidecar is stopped and removed with the other
support containers, which ends any SSH sessions into it. Nothing else is torn
down: the effective key set and the host key stay in the database, so a flow
the node resumes after a restart gets its sidecars back with the same keys and
host identity. Both entries are removed with the flow.

Web-terminal sessions are **not** tracked or explicitly torn down on job
cleanup. In practice they end when the workload container is removed.

## Known Limitations

- **The host key lives in the node database.** Losing the database (or a job
  moving to another node) means a new host key for the same hostname, and a
  returning client has to drop the old `known_hosts` entry.
- **Revocation does not cut live sessions.** A removed key is refused on the
  next attempt; an open shell stays open until it exits or the operation ends.
- **Abandoned shells are hung up, not killed.** When a client disconnects
  before the shell exits, `sshgw` sends SIGHUP to the shell and everything it
  started (found by a per-session environment marker). A process that ignores
  SIGHUP, or that scrubbed its environment, keeps running until the container
  ends.
- **Web-terminal grants are bearer tokens.** Possession of a valid signed
  terminal message + signature is sufficient to open a shell within its 5-minute
  TTL. There is no single-use / nonce enforcement.
- **Web-terminal container validation is lighter than SSH.** It does not
  re-inspect `opIndex` or the expected container name.
- **No web-terminal audit logging.** The SSH path logs every attach; the web
  terminal path does not emit equivalent audit events.
- **SSH authorization follows the standard Nosana header protocol.** Headers
  are reusable credentials for the job owner; they do not sign the request body.
  Use HTTPS and never expose or log them. Rate limiting remains a follow-up.
  Each request costs the shared middleware one on-chain job lookup.

## Local Smoke Test

The frps repository's README describes running `sshgw` on its own. To exercise
the full node path, start a local node with a locally built sidecar image (see
"Enable Host Support"), post a job with `ssh.public_keys`, and connect with the
command from "Connecting" using the devnet FRPS host. `docker logs
frpc-<jobId>-0` shows the `sshgw:` audit lines.
