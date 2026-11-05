import { InvalidOptionArgumentError, Option } from 'commander';

/*
 * Per-node limits for the VMs this node runs. Each caps what a job gets and sizes an unsized
 * one, so several nodes can split one host (one `nosana node start` per slice). Omitted: host
 * auto-detection.
 */

/** `--cores`: the vCPU budget for this node's VMs. */
export const coresOption = new Option('--cores <n>', 'vCPU budget for this node’s VMs').argParser(
  createPositiveIntParser('--cores'),
);

/** `--ram`: the memory budget for this node's VMs, in GiB. */
export const ramOption = new Option(
  '--ram <gib>',
  'memory budget for this node’s VMs, in GiB',
).argParser(createPositiveIntParser('--ram'));

/** `--disk`: the disk budget for this node's VMs, in GiB. */
export const diskOption = new Option(
  '--disk <gib>',
  'disk budget for this node’s VMs, in GiB',
).argParser(createPositiveIntParser('--disk'));

/** `--gpu-power-limit`: the power cap for each GPU this node's VMs use, in watts. */
export const gpuPowerLimitOption = new Option(
  '--gpu-power-limit <watts>',
  'power cap for each GPU this node’s VMs use, in watts (--vm)',
).argParser(createPositiveIntParser('--gpu-power-limit'));

/** A parser of a positive-integer value of the option `name`, with a CLI error otherwise. */
function createPositiveIntParser(name: string): (value: string) => number {
  return (value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new InvalidOptionArgumentError(`${name} must be a positive integer.`);
    }
    return n;
  };
}
