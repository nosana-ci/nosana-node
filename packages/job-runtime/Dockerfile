# The job runtime sidecar image. One container per job, separate from the node's
# own image; the node never bundles this package.
#
# Build from the repo root:
#   docker build -f packages/job-runtime/Dockerfile -t nosana/job-runtime:local .
# Run with GPU access for its GPU stats (the NVIDIA runtime bind-mounts
# nvidia-smi into the container; the node itself does not ask for a GPU):
#   docker run --rm --gpus all nosana/job-runtime:local

# Stage 1: compile the package. The repo's lifecycle scripts (host-manager
# schema fetch, ts-patch, typia) serve the node's own build and are skipped.
FROM node:22.23.4-bookworm-slim AS build

WORKDIR /nosana
COPY package.json npm-shrinkwrap.json tsconfig.json ./
# The workspace manifests, so `npm ci` can link them.
COPY packages/common/package.json ./packages/common/
COPY packages/container-orchestrator/package.json ./packages/container-orchestrator/
COPY packages/job-runtime/package.json ./packages/job-runtime/
COPY packages/vm-orchestrator/package.json ./packages/vm-orchestrator/
RUN npm ci --include=dev --ignore-scripts
COPY scripts/rewrite-dist-imports.mjs ./scripts/
COPY packages ./packages
# Emits the packages under dist/packages/<dir>/src, then points the bare
# `@nosana/*` workspace imports at the emitted copies.
RUN npx tsc -p packages/job-runtime/tsconfig.build.json \
  && node scripts/rewrite-dist-imports.mjs packages/job-runtime/dist

# Stage 2: the runtime. A glibc base is the one hard requirement: the mounted
# nvidia-smi is dynamically linked against it. Nothing else is installed.
FROM node:22.23.4-bookworm-slim

# Tell the NVIDIA runtime to mount the management tools (nvidia-smi and
# libnvidia-ml) and the compute libraries, whatever the daemon's defaults.
ENV NVIDIA_VISIBLE_DEVICES=all
ENV NVIDIA_DRIVER_CAPABILITIES=utility,compute
ENV NODE_ENV=production

WORKDIR /nosana

# The package has no dependencies of its own; it runs off the repo's
# production dependencies.
COPY package.json npm-shrinkwrap.json ./
COPY packages/common/package.json ./packages/common/
COPY packages/container-orchestrator/package.json ./packages/container-orchestrator/
COPY packages/job-runtime/package.json ./packages/job-runtime/
COPY packages/vm-orchestrator/package.json ./packages/vm-orchestrator/
RUN npm ci --omit=dev --ignore-scripts

COPY --from=build /nosana/packages/job-runtime/dist ./packages/job-runtime/dist

# The sidecar runs as the image's unprivileged user (`node`, uid 1000: see
# JOB_RUNTIME_UID in src/host/contract.ts). The node adds the runtime socket's
# group so the user can use the socket. The data volume is mounted on a
# directory the user owns, which a volume created on it takes over.
RUN mkdir -p /nosana-job-runtime && chown node:node /nosana-job-runtime
USER node

ENTRYPOINT ["node", "--no-warnings", "packages/job-runtime/dist/packages/job-runtime/src/main.js"]
