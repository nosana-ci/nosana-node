# Auto-update

The node runs under the auto-update wrapper (`auto-update/`, the
`nosana/nosana-node` image), which installs `@nosana/node` from npm and starts
it, and starts it again when it leaves asking for another process. Updates
happen at any time: between jobs, while the node is queued, and while it runs
a job. The job carries on in its sidecar meanwhile (see
`docs/job-runtime-sidecar.md`), and the node is down only for its own
restart.

Relevant code:

- `src/exitCodes.ts`: the protocol between node and wrapper (`ExitRequest`,
  `InstallRequest`), kept in sync with `auto-update/src/index.ts`.
- `src/version/index.ts`: the registry check (`newerVersion`) and leaving for
  a version (`leaveForVersion`); `validateCLIVersion` is the check at startup
  and at the top of each job loop cycle.
- `src/version/updateWatcher.ts`: the check while the node is in the job
  loop, and where the node may leave from.
- `src/NodeManager/node/Node.ts` (`run`): the two waits the node may leave
  during.

## An update

1. **Found.** At startup and at the top of each cycle the node reads its
   channel's dist-tag (`latest`, or `next` for a release candidate). In the
   job loop the update watcher reads it every 5 minutes besides.
2. **Installed beside the running node.** The node sends the wrapper
   `{type: 'install', version}` over IPC. The wrapper installs that version
   into its own npm prefix (`~/.nosana-node/<version>`, `NOSANA_NODE_INSTALL_DIR`
   to change it) while the node runs on, and answers
   `{type: 'installed', version, ok, error?}`. The running node's files are
   never touched: npm takes the package it replaces away for the whole of an
   install, and a running node would fail at its first lazy read of them.
3. **Left for.** The node exits with code 129 after sending
   `{type: 'update', inJobLoop, requestedVersion}`. The wrapper finds the
   version installed and starts it at once; the other versions are removed.
   The new node reads `NOSANA_NODE_IN_JOB_LOOP` and goes straight to the job
   loop: with a run onchain it takes the job over, otherwise it is still queued.

The node leaves at one of two points only, both waits where leaving costs the
job nothing: while it waits for a run (queued, its position is onchain), and
while it waits for its job's sidecar to exit (the sidecar runs the job on,
and the next node takes it over). A version found while the node claims or
finishes a job is left for at the next of those waits. Between jobs the
check at the top of the cycle leaves at once, the version installed first all
the same.

The wrapper says it installs on request with `NOSANA_NODE_WRAPPER_INSTALLS=true`
in the node's environment. Without it (an older wrapper) the node leaves at
once and the wrapper installs with no node running, the downtime there was;
an older node under a new wrapper does the same, as the wrapper installs on an
`update` exit whatever it does not have yet.

An install the wrapper cannot do (the registry down, or the wrapper pinned
with `NOSANA_NODE_VERSION`) is answered `ok: false`; the node logs it and
carries on, and the watcher asks again at its next poll. `NOSANA_NODE_VERSION=next`
does not pin: it follows the release candidates, updates and all. The wrapper keeps
the running version when an install on an `update` or `restart` exit fails,
after the restart delay, rather than leave nothing running.

## Trying it

`auto-update/seed.compose.yml` runs the wrapper with this checkout packed as
the version after the one on npm, with that version installed first, so the
update cycle runs end to end without publishing anything; see the comments
there and in `seed.Dockerfile`. A node seeded that way defers its startup
check to the job loop, so the update is found and installed there, mid-job
when a job is running. `JOB_RUNTIME_IMAGE` set in the shell is passed
through, for a sidecar built locally.
