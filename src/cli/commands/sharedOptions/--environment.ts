import { Option } from 'commander';

/**
 * `--vm`: the environment this node runs its jobs in, chosen by the operator at start, not by
 * the job. Without it each job's runtime runs as a container on the host; with it, in a golden VM.
 */
export const vmOption = new Option('--vm', 'run this node’s jobs inside a golden VM');

/**
 * `--cvm`: `--vm` with each job's golden VM booted as a confidential (AMD SEV-SNP) guest, its
 * memory encrypted. A host that cannot launch one is refused at start.
 */
export const cvmOption = new Option(
  '--cvm',
  'run this node’s jobs inside a confidential (AMD SEV-SNP) golden VM',
).implies({ vm: true });
