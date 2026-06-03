# SSH Gateway Access

The SSH gateway lets a job poster open an interactive shell inside a running
workload container without requiring the workload image to include `sshd`,
`dropbear`, or any SSH setup.

## Enable Host Support

Hosts opt in with:

```sh
NOSANA_SSH_GATEWAY_ENABLED=true
NOSANA_SSH_GATEWAY_IMAGE=registry.hub.docker.com/nosana/ssh-gateway:latest
```

Production defaults keep `NOSANA_SSH_GATEWAY_ENABLED=false`; operators must
explicitly enable the gateway on hosts that should accept SSH access.

For local devnet runs, `.env.dev` points `NOSANA_SSH_GATEWAY_IMAGE` at
`nosana/ssh-gateway:local`. `docker-run.sh` builds that image before starting
the node, so you can test with:

```sh
npm run dev:start -- --network devnet
```

without publishing the gateway image first.

When enabled, the node agent starts one `nosana-ssh-gateway` support container.
It does not publish an SSH port on the host. The gateway receives a read-only
bind mount of the Docker or Podman socket so its root-owned attach helper can
run `exec` into selected workload containers. SSH users do not receive direct
socket access.

Gateway host keys are stored in the named runtime volume:

```txt
nosana-ssh-gateway-host-keys
```

Per-job authorized keys are not stored in the node config directory anymore.
The node pushes them directly into the running gateway container under:

```txt
/nosana-ssh/keys
```

Wallet-signed ephemeral SSH grants are stored separately under:

```txt
/nosana-ssh/grants
```

The gateway only emits unexpired grant keys during SSH authentication and
removes expired grant files opportunistically.

The existing FRPC container exposes the gateway through a `tcpmux/httpconnect`
proxy and reaches it by container DNS:

```txt
nosana-ssh-gateway:22
```

The public SSH hostname is:

```txt
<node-id>-ssh.node.k8s.<env>.nos.ci
```

Because FRPS exposes all SSH gateways through one shared TCPMUX
HTTP CONNECT port, users connect through an SSH `ProxyCommand`. The proxy host
is the FRPS/NLB address, and the SSH target host is the node-specific SSH
hostname above:

```txt
ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>
```

For example, if the FRPS/NLB host is `node.k8s.dev.nos.ci` and the shared
TCPMUX HTTP CONNECT port is `5002`, the SSH option is:

```sh
-o 'ProxyCommand socat - PROXY:node.k8s.dev.nos.ci:%h:%p,proxyport=5002'
```

## Add SSH Keys To A Job

The job poster adds public keys to the job definition. The preferred shape is:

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
      "args": {
        "image": "ubuntu:24.04",
        "cmd": "sleep infinity"
      }
    }
  ]
}
```

For compatibility, the agent also accepts `ssh.authorized_keys`,
`ssh.publicKeys`, `ssh.authorizedKeys`, top-level `ssh_public_keys`,
`sshPublicKeys`, `authorized_keys`, `authorizedKeys`, and the same `ssh` object
under `global`.

Keys must be plain OpenSSH public key lines, not full `authorized_keys` entries
with options. The node validates the key blob, de-duplicates keys, caps the
number and total size of keys, and writes accepted keys with restrictive
OpenSSH key options.

At job start, the agent pushes the authorized keys for the SSH user directly
into the gateway container. During job cleanup, the key file is removed and any
active SSH sessions for that job user are killed.

## Authorize A Temporary SSH Key With A Wallet

Job posters do not need to pre-add SSH keys to the job definition. A client can
generate a temporary SSH key, ask the job poster wallet to sign an
authorization message, and submit that signed grant to the node:

```http
POST /job/<jobId>/ssh/authorize
```

Body:

```json
{
  "message": "Nosana SSH Authorization v1\n\njob: <jobId>\nnode: <nodeId>\nsshUser: nosana-<jobId>\nsshPublicKey: ssh-ed25519 AAAAC3...\nexpiresAt: 2026-06-03T23:00:00Z\nnetwork: devnet\naudience: nosana-ssh-gateway",
  "signature": "<base64-ed25519-signature>"
}
```

The node verifies that the active job exists locally, the signature matches the
job poster public key, the message targets this node and SSH user, the SSH key
is valid, and `expiresAt` is still fresh. Temporary grants are capped at a
short lifetime and only need to be valid when the SSH login starts; an already
established session can continue until disconnect or job cleanup.

## Connect To A Job

The SSH username is always:

```txt
nosana-<jobId>
```

For a job with one running `container/run` operation:

```sh
ssh \
  -o 'ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>' \
  nosana-<jobId>@<node-id>-ssh.node.k8s.<env>.nos.ci
```

The gateway authenticates the key, finds the workload container by:

```txt
com.nosana.job=<jobId>
```

It then verifies the selected container's labels, operation index, expected
Nosana container name, and running state before executing `bash`, falling back
to `sh`.

The SSH daemon is locked down for this forced-command use case: password and
keyboard-interactive authentication are disabled, forwarding and tunnels are
disabled, only `nosana-*` users are allowed, and connection/authentication
limits are configured.

## Select An Operation In Multi-Container Jobs

Each workload container is labeled with:

```txt
com.nosana.job=<jobId>
com.nosana.op=<opId>
com.nosana.opIndex=<index>
```

If a job has multiple running `container/run` operations, specify the operation
ID as the SSH command. Use `-t` so OpenSSH allocates a TTY for the interactive
shell:

```sh
ssh -t \
  -o 'ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>' \
  nosana-<jobId>@<node-id>-ssh.node.k8s.<env>.nos.ci web

ssh -t \
  -o 'ProxyCommand socat - PROXY:<frps-host>:%h:%p,proxyport=<tcpmux-http-connect-port>' \
  nosana-<jobId>@<node-id>-ssh.node.k8s.<env>.nos.ci worker
```

For example:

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
      "args": {
        "image": "nginx:1.27"
      }
    },
    {
      "id": "worker",
      "type": "container/run",
      "args": {
        "image": "ubuntu:24.04",
        "cmd": "sleep infinity"
      }
    }
  ]
}
```

Connecting with `web` targets the container labeled `com.nosana.op=web`.
Connecting with `worker` targets the container labeled `com.nosana.op=worker`.
If no operation is supplied and multiple containers match the job, the gateway
rejects the connection instead of guessing.

Gateway logs include authorized-key lookup fingerprints and attach audit events
with user, job, operation, container, source address when available, and the
accept/reject reason.

## Local Smoke Test

For local development, build the gateway image and run a labeled workload on the
shared network:

```sh
docker build -t nosana/ssh-gateway:local containers/ssh-gateway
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
install -m 600 /dev/null ~/.nosana/ssh/keys/nosana-test-job.authorized_keys
printf 'restrict,pty %s\n' "$(cat ~/.ssh/id_ed25519.pub)" > ~/.nosana/ssh/keys/nosana-test-job.authorized_keys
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

For local direct SSH testing only, publish port 22 to loopback or run an SSH
client from another container on `NOSANA_GATEWAY`. Production access should go
through the FRPC hostname above.
