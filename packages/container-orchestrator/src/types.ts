/** COPY of the node's provider/types.ts ReturnedStatus; the package has no node imports. */
export type ReturnedStatus<T = undefined> =
  | { status: true; result?: T; error?: never }
  | { status: false; error: Error | unknown; result?: never };

// COPY of the node's src/global.d.ts: the orchestrators tag thrown errors
// with an event type. It lives in a module the orchestrators import rather
// than in a .d.ts, so it is in the program of any build that compiles them,
// whether or not that build's tsconfig globs this package's sources (the
// sidecar's does not; it reaches the package through the workspace link).
declare global {
  interface Error {
    eventType?: string;
  }
}
