FROM node:22.23.4 AS wrapper

ARG CONTAINER_TAG=0.0.0

WORKDIR /nosana

COPY . .
RUN npm ci \
 && npm run build \
 && npm ci --omit=dev
ENV NODE_ENV production
ENV APP_ENV prd

ENTRYPOINT ["node", "dist/src/index.js"]

# `--target vm`: the same wrapper, for a node that runs its jobs in VMs (`--vm`,
# `--cvm`) from its container, with the tools it starts them with. Passing a GPU
# through to an SEV-SNP guest needs QEMU 10.1 or newer, which Debian 12 does not
# have, so the base is Ubuntu 26.04 (QEMU 10.2, OVMF 2025.11) and Node comes
# from the stage above.
FROM ubuntu:26.04 AS vm
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates qemu-system-x86 qemu-utils ovmf socat genisoimage numactl \
 && rm -rf /var/lib/apt/lists/*
COPY --from=wrapper /usr/local/bin/node /usr/local/bin/node
COPY --from=wrapper /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY --from=wrapper /nosana /nosana
WORKDIR /nosana
ENV NODE_ENV=production APP_ENV=prd
ENTRYPOINT ["node", "dist/src/index.js"]

# The default target: the node's container image.
FROM wrapper
