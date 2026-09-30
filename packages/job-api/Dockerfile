# The job API sidecar image. One container per job, separate from the node's
# own image; the node never bundles this package.
#
# Build from the repo root:
#   docker build -f packages/job-api/Dockerfile -t nosana/job-api:local .
# Run with GPU access and the host pid namespace, which is how the node will
# start it (the NVIDIA runtime bind-mounts nvidia-smi into the container):
#   docker run --rm --gpus all --pid=host nosana/job-api:local

# Stage 1: compile the package. The repo's lifecycle scripts (host-manager
# schema fetch, ts-patch, typia) serve the node's own build and are skipped.
FROM node:20-bookworm-slim AS build

WORKDIR /nosana
COPY package.json npm-shrinkwrap.json tsconfig.json ./
RUN npm ci --include=dev --ignore-scripts
COPY packages/job-api ./packages/job-api
RUN npx tsc -p packages/job-api/tsconfig.build.json

# Stage 2: the runtime. A glibc base is the one hard requirement: the mounted
# nvidia-smi is dynamically linked against it. `procps` supplies the `ps` the
# GPU stats sampling uses to walk a GPU process up to its container.
FROM node:20-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends procps \
  && rm -rf /var/lib/apt/lists/*

# Tell the NVIDIA runtime to mount the management tools (nvidia-smi and
# libnvidia-ml) and the compute libraries, whatever the daemon's defaults.
ENV NVIDIA_VISIBLE_DEVICES=all
ENV NVIDIA_DRIVER_CAPABILITIES=utility,compute
ENV NODE_ENV=production

WORKDIR /nosana

# The package has no dependencies of its own; it runs off the repo's
# production dependencies.
COPY package.json npm-shrinkwrap.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY packages/job-api/package.json ./packages/job-api/
COPY --from=build /nosana/packages/job-api/dist ./packages/job-api/dist

ENTRYPOINT ["node", "--no-warnings", "packages/job-api/dist/main.js"]
