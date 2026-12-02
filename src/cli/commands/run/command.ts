import { Argument, Command, Option } from 'commander';

import { runJob } from './action.js';
import {
  configOption,
  gpuOption,
  verboseOption,
  walletOption,
  coresOption,
  ramOption,
  diskOption,
  gpuPowerLimitOption,
  vmOption,
  cvmOption,
} from '../sharedOptions/index.js';

export * from './action.js';

export const runNodeCommand = new Command('run')
  .description('Run Job Definition File')
  .addArgument(
    new Argument('<job-definition-file>', 'Job Definition File').argOptional(),
  )
  .addOption(new Option('--url <url>', 'Url path for the JSON flow'))
  .addOption(configOption)
  .addOption(
    new Option(
      '--docker, --podman <path>',
      'Podman/Docker socket path',
    ).default('~/.nosana/podman/podman.sock'),
  )
  .addOption(walletOption)
  .addOption(gpuOption)
  .addOption(coresOption)
  .addOption(ramOption)
  .addOption(diskOption)
  .addOption(gpuPowerLimitOption)
  .addOption(vmOption)
  .addOption(cvmOption)
  .addOption(verboseOption)
  .action(runJob);
