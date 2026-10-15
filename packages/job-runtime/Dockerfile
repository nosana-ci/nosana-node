# The job runtime sidecar image. One container per job, separate from the node's
# own image; the node never bundles this package.
#
# Build from the repo root:
#   docker build -f packages/job-runtime/Dockerfile -t nosana/job-runtime:local .
# Run with GPU access and the host pid namespace, which is how the node will
# start it (the NVIDIA runtime bind-mounts nvidia-smi into the container):
#   docker run --rm --gpus all --pid=host nosana/job-runtime:local

# Stage 1: compile the package. The repo's lifecycle scripts (host-manager
# schema fetch, ts-patch, typia) serve the node's own build and are skipped.
FROM node:20-bookworm-slim AS build

WORKDIR /nosana
COPY package.json npm-shrinkwrap.json tsconfig.json ./
RUN npm ci --include=dev --ignore-scripts
COPY packages/job-runtime ./packages/job-runtime
RUN npx tsc -p packages/job-runtime/tsconfig.build.json

# Stage 2: the runtime. A glibc base is the one hard requirement: the mounted
# nvidia-smi is dynamically linked against it. Nothing else is installed: the
# GPU stats sampling walks a GPU process up to its container through /proc.
FROM node:20-bookworm-slim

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

COPY packages/job-runtime/package.json ./packages/job-runtime/
COPY --from=build /nosana/packages/job-runtime/dist ./packages/job-runtime/dist

ENTRYPOINT ["node", "--no-warnings", "packages/job-runtime/dist/main.js"]
