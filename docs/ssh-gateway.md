# Interactive Job Access (SSH Gateway & Web Terminal)

Nosana can open an interactive shell inside a running workload container without
requiring the workload image to include `sshd`, `dropbear`, or any Nosana
software. There are three access paths:

1. **SSH with a key in the job definition** — a public key baked into the job.
2. **SSH with an authorized key** — temporary CLI access or a permanent deployment key.
3. **Web terminal** — a browser terminal streamed over a WebSocket.

Paths 1 and 2 go through the **SSH gateway** container. Path 3 does not use SSH
at all and streams a `docker exec` / `podman exec` PTY directly from the node.

The two features are independent and are toggled with separate flags:

```sh
NOSANA_SSH_GATEWAY_ENABLED=true      # paths 1 and 2 (SSH gateway)
NOSANA_WEB_TERMINAL_ENABLED=true     # path 3 (web terminal)
```

Both default to `false`. Both also require the node to talk to the container
runtime over a **socket** (`RUNTIME` protocol `socket`); they are unavailable
when the node talks to the runtime over TCP.

Relevant code:

- `src/NodeManager/provider/sshGateway.ts` — key/grant handling, FRP proxy.
- `src/NodeManager/provider/webTerminal.ts` — PTY exec session.
- `src/NodeManager/node/api/routes/post/ssh-authorize.ts` — grant endpoint.
- `src/NodeManager/node/api/routes/wss/terminal/*` — web-terminal route + auth.
- `src/NodeManager/configs/configs.ts` — feature flags.
- [nosana-ci/tools/containers/ssh-gateway](https://gitlab.com/nosana-ci/tools/containers/ssh-gateway)
  — the gateway image, in its own repository.

## Enable Host Support

Hosts opt in with the environment variables above. Production defaults keep both
features disabled; operators must explicitly enable the ones they want.

The SSH gateway image is pinned in `src/NodeManager/configs/configs.ts`
(`sshGatewayImage`) and bumped automatically when the
[ssh-gateway](https://gitlab.com/nosana-ci/tools/containers/ssh-gateway)
repository publishes a release; `NOSANA_SSH_GATEWAY_IMAGE` overrides the pin.
To test local gateway changes, build the image from a checkout of that
repository and point the node at it (`docker-run.sh` forwards the variable):

```sh
docker build -t nosana/ssh-gateway:local ../ssh-gateway
NOSANA_SSH_GATEWAY_IMAGE=nosana/ssh-gateway:local npm run dev:start -- --network devnet
```

## Gateway Architecture

When the SSH gateway is enabled, the node agent starts one
`nosana-ssh-gateway` support container. It does **not** publish an SSH port on
the host. The container is created with:

- A **read-only** bind mount of the runtime socket (`/var/run/docker.sock` or
  `/run/podman/podman.sock`) so its root-owned attach helper can `exec` into
  workload containers. SSH users never get direct socket access.
- A named volume `nosana-ssh-gateway-host-keys` mounted at `/nosana-ssh/host-keys`
  so host keys survive gateway restarts.
- Dropped capabilities (`AUDIT_WRITE`, `MKNOD`, `NET_RAW`), a `pidsLimit` of
  128, and a 256 MiB memory limit.
- `restart_policy: on-failure`.

The gateway is **stateless**: per-job keys live inside its filesystem. The effective key set is persisted in the node
database, separate from the original job definition. On node or gateway restart,
the node restores the saved set, including empty sets after revocation. Keys
from the original job definition are used only before the first saved override.

Per-job authorized keys are pushed straight into the running gateway container
over the runtime socket (no host bind mount) under:

```txt
/nosana-ssh/keys/nosana-<jobId>.authorized_keys
```

Permanent and temporary keys share this file. Temporary keys use OpenSSH's
[`expiry-time`](https://man.openbsd.org/sshd.8#expiry-time) option (`YYYYMMDDHHMMSSZ`); permanent keys have no expiry option.
Files are replaced atomically. Legacy `.grant` files are cleared when applying
the effective set, so they cannot bypass a revocation.

### FRP Exposure

The existing FRPC container exposes the gateway through a `tcpmux/httpconnect`
proxy and reaches it by container DNS (`nosana-ssh-gateway:22`). The public SSH
hostname is:

```txt
<node-id>-ssh.<frp-server-addr>
```

which resolves to something like `<node-id>-ssh.node.k8s.<env>.nos.ci`. All
nodes share one TCPMUX HTTP CONNECT port, so no dedicated SSH port is required
per host and clients connect through an SSH `ProxyCommand`:

```txt
ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>
```

For example, with FRPS/NLB host `node.k8s.dev.nos.ci` and TCPMUX port `5002`:

```sh
-o 'ProxyCommand socat - PROXY:node.k8s.dev.nos.ci:%h:%p,proxyport=5002'
```

## Container Selection And Labels

Every workload container is labeled with:

```txt
com.nosana.job=<jobId>
com.nosana.op=<opId>
com.nosana.opIndex=<index>
```

The container name follows `<jobId>-<opIndex>`.

The **SSH gateway** (`nosana-attach`) performs full validation before attaching:
it lists containers by `com.nosana.job` (plus `com.nosana.op` when an operation
selector is given), requires **exactly one** match, then re-inspects the chosen
container and confirms the job label, the operation label (if a selector was
supplied), a numeric `opIndex`, the expected `<jobId>-<opIndex>` name, and that
the container is running. If a job has multiple matching containers and no
operation selector is supplied, the gateway rejects the connection rather than
guessing.

The **web terminal** (`webTerminal.ts`) performs a lighter selection: it lists
containers by `com.nosana.job` (plus `com.nosana.op` when the signed grant
carries an `op`) filtered to `status=running`, and requires exactly one match
(it errors on zero or multiple). It does **not** re-inspect `opIndex` or the
container name. See "Known Limitations" below.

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

For compatibility the agent also accepts these aliases (all de-duplicated
together): `ssh.authorized_keys`, `ssh.authorizedKeys`, `ssh.publicKeys`,
top-level `ssh_public_keys`, `sshPublicKeys`, `authorized_keys`,
`authorizedKeys`, and the same `ssh` object nested under `global`.

Keys must be plain OpenSSH public-key lines (algorithm + base64 blob + optional
comment), **not** full `authorized_keys` entries with options. The node:

- Validates the base64 blob and that the embedded algorithm matches the prefix.
- Accepts only `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp{256,384,521}`, and
  the `sk-*@openssh.com` FIDO variants.
- Caps keys at **10** per job and **64 KiB** total. **If either cap is exceeded,
  the entire key set is dropped** (no keys are installed for that job).
- Writes accepted keys with restrictive OpenSSH options: `restrict,pty`.

At job start the agent pushes the authorized keys into the gateway. During job
cleanup the key file is removed and any active SSH sessions for that job user are
killed.

## SSH — Option 2: Authorize And Manage Keys

All SSH HTTP routes validate the standard Nosana `Authorization: message:signature`
header using `@nosana/authorization`'s `validateHeaders`, against the active job's
`flow.project` wallet. Clients should use Kit's SSH service, which generates the
header through `generateHeaders`. Deployment manager must sign with the deployment
wallet, not the dashboard user's wallet. Do not log headers or signatures.

The previous `{ message, signature }` request body is no longer supported.
Web-terminal authentication is unchanged and still uses its own signed grant.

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
cleanup. Explicit `null` is invalid. Authorization-header validation and SSH key
expiry are separate: the key lifetime does not change the header validator.

Success (`201`):

```json
{
  "authorized": true,
  "job": "<jobId>",
  "sshUser": "nosana-<jobId>",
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
new connections; existing SSH sessions remain open. Job cleanup removes all
keys and terminates the job user's sessions.

Writes are serialized per job. Desired state is saved before applying it to the
gateway. If gateway application fails, the request fails; retry or restoration
applies the saved state. A failed response must never be reported as successful
revocation. Listing returns desired state, not proof the gateway has applied it.

Errors use `{ error: string }`: invalid input `400`, invalid/missing auth `401`,
missing/ended job `404`, provider unavailable `503`, and gateway failure `502`.

Deployment manager must adopt Kit's `ssh.replaceKeys` for running jobs to support
removals. The deployed devnet schema checked on 2026-08-30 still describes only
addition of keys to running jobs; saving deployment keys alone does not invoke
these new replacement/revocation operations.

The CLI can keep using Kit's `ssh.authorizeEphemeralKey` convenience method,
which defaults to four minutes. CLI versions sending the old signed-body format
must update before using this node version.

### Connecting

The SSH username is always `nosana-<jobId>`. For a job with one running
container:

```sh
ssh \
  -o 'ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>' \
  nosana-<jobId>@<node-id>-ssh.node.k8s.<env>.nos.ci
```

For a multi-container job, pass the operation ID as the SSH command and use `-t`
so OpenSSH allocates a TTY:

```sh
ssh -t \
  -o 'ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>' \
  nosana-<jobId>@<node-id>-ssh.node.k8s.<env>.nos.ci worker
```

After authentication the forced command attaches to the selected container and
runs `bash`, falling back to `sh`.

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

The node looks the job up on chain (`sdk.jobs.get`) and validates the grant the
same way as the SSH grant, against the **job poster** (`job.project`):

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

The web terminal needs neither the SSH gateway container, SSH keys, temporary
keys, OpenSSH, nor FRP TCPMUX — only `NOSANA_WEB_TERMINAL_ENABLED=true` and
socket access to the runtime.

## Security Model

The SSH daemon (`sshd_config` in the ssh-gateway repository) is locked down for its
forced-command role:

- `PasswordAuthentication no`, `KbdInteractiveAuthentication no`,
  `AuthenticationMethods publickey` — public key only.
- `AllowUsers nosana-*`, `PermitRootLogin no`, `PermitEmptyPasswords no`.
- `DisableForwarding yes`, `AllowTcpForwarding no`, `AllowAgentForwarding no`,
  `X11Forwarding no`, `PermitTunnel no`.
- `PermitUserEnvironment no`, `PermitUserRC no` — no env injection or user RC.
- `LoginGraceTime 30`, `MaxAuthTries 3`, `MaxStartups 10:30:30`,
  `MaxSessions 2`, `LogLevel VERBOSE`.
- `AuthorizedKeysCommand` (`nosana-keys`, run as root) emits per-job keys plus
  unexpired grant keys.
- `Match User nosana-*` forces the command `nosana-into-container`.

Privilege separation:

- `nosana-into-container` runs as the unprivileged dynamic SSH user and only
  forwards the operation selector to the root-owned helper via a tightly scoped
  sudoers rule (`%nosana-ssh ALL=(root) NOPASSWD: /usr/local/bin/nosana-attach`).
- `nosana-attach` is the **only** thing that touches the runtime socket. It
  derives the job identity from `SUDO_USER` (never from arguments), re-validates
  the container, and logs every accept/reject with user, job, operation,
  container, and source address.
- `nosana-sync-users` reserves the socket's gid with a placeholder group on
  every loop, so a dynamically created SSH user can never be handed a primary
  gid that matches the socket's gid (which would grant root-equivalent socket
  access). It also removes stale users once their keys/grants are gone and no
  processes remain.

Host keys are persisted in the `nosana-ssh-gateway-host-keys` volume.

## Cleanup Behavior

When a job ends, the node calls `cleanupSshAccessForJob` (from `TaskManager`),
which persists an empty effective key set, removes the job's
`authorized_keys` file and grant directory from the gateway, and kills the SSH
user's processes (`pkill -KILL -u nosana-<jobId>`). The sync loop then removes
the now-keyless user.

Web-terminal sessions are **not** tracked or explicitly torn down on job
cleanup. In practice they end when the workload container is removed at job
cleanup: the exec stream closes, `bridgeTerminalSession` cleans up, and new
sessions fail because no running container matches the job. See below.

## Known Limitations

These reflect the current implementation and are candidates for hardening:

- **Web-terminal grants are bearer tokens.** Unlike an SSH grant (which is bound
  to a public key and requires the private key), possession of a valid signed
  terminal message + signature is sufficient to open a shell within its 5-minute
  TTL. There is no single-use / nonce enforcement; the message travels over the
  TLS-terminated FRP tunnel.
- **Web-terminal container validation is lighter than SSH.** It does not
  re-inspect `opIndex` or the expected container name (the SSH path does).
- **No web-terminal audit logging.** The SSH path logs every attach; the web
  terminal path does not emit equivalent audit events.
- **No explicit web-terminal session teardown.** Sessions rely on the container
  being removed rather than on an active close/deny hook at job cleanup.
- **Web-terminal `network`/`audience` remain optional in signed messages.**
  This HTTP SSH update does not change the terminal protocol.
- **SSH authorization follows the standard Nosana header protocol.** Headers
  are reusable credentials for the job owner; they do not sign the request body.
  Use HTTPS and never expose or log them. Rate limiting remains a follow-up.

## Local Smoke Test

Build the gateway image from a checkout of the ssh-gateway repository and run a
labeled workload on the shared network:

```sh
docker build -t nosana/ssh-gateway:local ../ssh-gateway
docker network create NOSANA_GATEWAY || true
docker run -d --name test-job-0 \
  --network NOSANA_GATEWAY \
  --label com.nosana.job=test-job \
  --label com.nosana.op=shell \
  --label com.nosana.opIndex=0 \
  alpine:3.20 sleep infinity
```

Write a test key:

```sh
mkdir -p ~/.nosana/ssh/keys
printf 'restrict,pty %s\n' "$(cat ~/.ssh/id_ed25519.pub)" \
  > ~/.nosana/ssh/keys/nosana-test-job.authorized_keys
chmod 600 ~/.nosana/ssh/keys/nosana-test-job.authorized_keys
```

Start the gateway:

```sh
docker run --rm --name nosana-ssh-gateway \
  --network NOSANA_GATEWAY \
  -e RUNTIME=docker \
  -e DOCKER_HOST=unix:///var/run/docker.sock \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -v ~/.nosana/ssh:/nosana-ssh \
  nosana/ssh-gateway:local
```

For local direct SSH testing, publish port 22 to loopback or run an SSH client
from another container on `NOSANA_GATEWAY`. Production access goes through the
FRPC hostname above.

## Runtime migration

The Docker image now uses Node 22.23.2. The authorization package requires Node
20.18 or newer; the previous image pinned 20.11.1. Rebuild the image before
starting this version so the new dependency and supported runtime are installed.
