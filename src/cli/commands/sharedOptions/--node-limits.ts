import { InvalidOptionArgumentError, Option } from 'commander';

/** Parse a positive-integer option value, or throw a friendly CLI error. */
function positiveInt(name: string) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new InvalidOptionArgumentError(
        `${name} must be a positive integer.`,
      );
    }
    return n;
  };
}

/**
 * Per-node hardware limits for the VMs this node runs. Each caps what a job gets
 * and sizes an unsized one, so several nodes can split one host (run one
 * `nosana node start` per slice). Omitted ⇒ host auto-detection.
 */
export const coresOption = new Option(
  '--cores <n>',
  'vCPU budget for this node’s VMs',
).argParser(positiveInt('--cores'));

export const ramOption = new Option(
  '--ram <gib>',
  'memory budget for this node’s VMs, in GiB',
).argParser(positiveInt('--ram'));

export const diskOption = new Option(
  '--disk <gib>',
  'disk budget for this node’s VMs, in GiB',
).argParser(positiveInt('--disk'));

export const gpuPowerLimitOption = new Option(
  '--gpu-power-limit <watts>',
  'power cap for each GPU this node’s VMs use, in watts (--vm)',
).argParser(positiveInt('--gpu-power-limit'));
