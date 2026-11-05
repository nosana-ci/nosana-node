import { Option } from 'commander';

/**
 * `--vm`: the environment this node runs its jobs in, chosen by the operator at start, not by
 * the job. Without it each job's runtime runs as a container on the host; with it, in a golden VM.
 */
export const vmOption = new Option('--vm', 'run this node’s jobs inside a golden VM');
