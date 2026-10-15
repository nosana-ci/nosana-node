// COPY of src/NodeManager/provider/containerOrchestration/labels.ts (the
// package never imports from the node).
/**
 * Labels the node stamps on the containers it runs, so they can be found
 * again through the runtime instead of by name.
 */
export const JOB_LABEL = 'com.nosana.job';
export const OP_LABEL = 'com.nosana.op';
/** The operation's execution group (its id when the job set none). */
export const GROUP_LABEL = 'com.nosana.group';
export const OP_INDEX_LABEL = 'com.nosana.opIndex';
export const SERVICE_LABEL = 'com.nosana.service';

/** Job and operation ids become container names and label values. */
export function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(value);
}
