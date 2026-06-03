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

By default, SSH keys are stored under the node config directory:

```txt
<config>/ssh
```

The `start` command's `--config` option defaults to `~/.nosana/`, so the default
host path is `~/.nosana/ssh`. `NOSANA_SSH_GATEWAY_KEYS_DIR` can still override
this for custom deployments.

For local devnet runs, `.env.dev` points `NOSANA_SSH_GATEWAY_IMAGE` at
`nosana/ssh-gateway:local`. `docker-run.sh` builds that image before starting
the node, so you can test with:

```sh
npm run dev:start -- --network devnet
```

without publishing the gateway image first.

When enabled, the node agent starts one `nosana-ssh-gateway` support container.
It does not publish an SSH port on the host. The existing FRPC container exposes
the gateway through a `tcpmux/httpconnect` proxy and reaches it by container DNS:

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

At job start, the agent writes the authorized keys for the SSH user:

```txt
<config>/ssh/keys/nosana-<jobId>.authorized_keys
```

The file is removed during job cleanup.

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

and runs `bash`, falling back to `sh`.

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

## Local Smoke Test

For local development, build the gateway image and run a labeled workload on the
shared network:

```sh
docker build -t nosana/ssh-gateway:local containers/ssh-gateway
docker network create NOSANA_GATEWAY || true
docker run -d --name nosana-ssh-test \
  --network NOSANA_GATEWAY \
  --label com.nosana.job=test-job \
  --label com.nosana.op=shell \
  alpine:3.20 sleep infinity
```

Write a test key:

```sh
mkdir -p ~/.nosana/ssh/keys
install -m 600 /dev/stdin ~/.nosana/ssh/keys/nosana-test-job.authorized_keys < ~/.ssh/id_ed25519.pub
```

Start the gateway:

```sh
docker run --rm --name nosana-ssh-gateway \
  --network NOSANA_GATEWAY \
  -e RUNTIME=docker \
  -e DOCKER_HOST=unix:///var/run/docker.sock \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v ~/.nosana/ssh:/nosana-ssh \
  nosana/ssh-gateway:local
```

For local direct SSH testing only, publish port 22 to loopback or run an SSH
client from another container on `NOSANA_GATEWAY`. Production access should go
through the FRPC hostname above.
