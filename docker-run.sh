#!/bin/bash
set -e

# Build the Docker images
docker build -t nosana_node:latest --add-host=host.docker.internal:host-gateway -f Dockerfile .
docker build -t nosana/ssh-gateway:local -f containers/ssh-gateway/Dockerfile containers/ssh-gateway

# Create the network if it doesn't exist
docker network create --driver bridge --subnet 192.168.101.0/24 --gateway 192.168.101.1 NOSANA_GATEWAY 2>/dev/null || true

# Run the container with file watching
docker run -it --rm \
  --name nosana-node \
  --network NOSANA_GATEWAY \
  --env APP_ENV=development \
  --env NOSANA_HOST_CONFIG_PATH="${HOME}/.nosana" \
  -v "${HOME}"/.nosana/:/root/.nosana/ \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$(pwd)"/src:/nosana/src \
  -v "$(pwd)"/package.json:/nosana/package.json \
  -v "$(pwd)"/tsconfig.json:/nosana/tsconfig.json \
  nosana_node:latest \
  "$@"
