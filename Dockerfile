# @nosana/kit and @solana/kit need Node 20.18 or newer.
FROM node:22.23.4 AS base

WORKDIR /nosana

COPY package.json .
COPY npm-shrinkwrap.json .
# The workspace manifests, so `npm ci` can link them.
COPY packages/common/package.json ./packages/common/
COPY packages/container-orchestrator/package.json ./packages/container-orchestrator/
COPY packages/job-runtime/package.json ./packages/job-runtime/
COPY packages/vm-orchestrator/package.json ./packages/vm-orchestrator/

RUN npm ci --include=dev

FROM base AS production

COPY . .

ENTRYPOINT ["/bin/sh", "-c", "exec npx nodemon --legacy-watch --exec 'node --no-warnings --loader ts-node/esm src/index.ts' -- \"$@\"", "--"]
