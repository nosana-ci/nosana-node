import chalk from 'chalk';
import { InvalidOptionArgumentError, Option } from 'commander';

// A GPU index, or (--vm only) a PCI address in sysfs's form (`0000:07:00.0`)
// or nvidia-smi's (`00000000:07:00.0`).
const GPU_ENTRY = '(\\d+|[0-9a-f]{1,8}:[0-9a-f]{2}:[0-9a-f]{2}\\.[0-9a-f])';

function validateGPUOption(value: string) {
  if (!value.match(new RegExp(`^${GPU_ENTRY}(,${GPU_ENTRY})*$`, 'i')) && value !== 'all') {
    throw new InvalidOptionArgumentError(
      'Expected a comma seperated list of GPU indices or PCI addresses (--vm), or "all"',
    );
  }

  console.warn(
    chalk.yellow(
      `Setting GPU device ${value}, please ensure your nvidia-ctk is correctly configured to generate using device index naming strategy to avoid errors.`,
    ),
  );

  return value;
}

export const gpuOption = new Option('--gpu <gpus>', 'set gpu devices')
  .argParser(validateGPUOption)
  .default('all');
