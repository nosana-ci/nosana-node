import { Option } from 'commander';

/**
 * Execution environment this node runs jobs in, chosen by the operator at
 * start (not by the job). Without the flag, each job's runtime runs as a
 * container on the host; with `--vm`, it runs inside a golden VM.
 */
export const vmOption = new Option(
  '--vm',
  'run this node’s jobs inside a golden VM',
);
