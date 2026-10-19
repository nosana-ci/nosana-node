/** COPY of the node's provider/types.ts ReturnedStatus; the package has no node imports. */
export type ReturnedStatus<T = undefined> =
  | { status: true; result?: T; error?: never }
  | { status: false; error: Error | unknown; result?: never };
