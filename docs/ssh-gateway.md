# SSH Gateway Manual Test

The node can expose SSH access to workload containers without requiring SSH inside
the workload image. Set `NOSANA_SSH_GATEWAY_ENABLED=true` and point
`NOSANA_SSH_GATEWAY_IMAGE` at a built/published image from `containers/ssh-gateway`.
The agent does not publish an SSH port on the host; FRPC reaches the gateway as
`nosana-ssh-gateway:22` on the shared `NOSANA_GATEWAY` container network.

1. Start a test workload:

```sh
docker run -d --name nosana-ssh-test --label com.nosana.job=test-job alpine:3.20 sleep infinity
```

2. Write a test public key:

```sh
sudo mkdir -p /var/lib/nosana-ssh/keys
sudo install -m 600 /dev/stdin /var/lib/nosana-ssh/keys/nosana-test-job.authorized_keys < ~/.ssh/id_ed25519.pub
```

3. Start the gateway on the same container network:

```sh
docker build -t nosana/ssh-gateway:local containers/ssh-gateway
docker network create NOSANA_GATEWAY || true
docker run --rm --name nosana-ssh-gateway \
  --network NOSANA_GATEWAY \
  -e RUNTIME=docker \
  -e DOCKER_HOST=unix:///var/run/docker.sock \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /var/lib/nosana-ssh:/nosana-ssh \
  nosana/ssh-gateway:local
```

4. For a local direct test only, publish port 22 to loopback or exec an SSH
   client from another container on `NOSANA_GATEWAY`. Production access should use
   the FRPC `tcpmux/httpconnect` hostname:

```sh
ssh nosana-test-job@<node-id>-ssh.node.k8s.<env>.nos.ci
```

The shell should land inside the workload container. Deleting
`/var/lib/nosana-ssh/keys/nosana-test-job.authorized_keys` revokes new access
after the gateway user sync loop observes the change.
