import { Command, Option } from 'commander';

import { configOption, gpuOption } from '../sharedOptions/index.js';
import { vmSetup } from './action.js';

export * from './action.js';

export const vmSetupCommand = new Command('vm-setup')
  .description(
    'Prepare this host, with sudo, for a --vm node run without root: bind the GPUs to ' +
      'vfio-pci and let the user open QEMU’s devices (until reboot)',
  )
  .addOption(
    new Option('--user <name>', 'the user the node will run as (default: the user running sudo)'),
  )
  .addOption(gpuOption)
  .addOption(configOption)
  .action(vmSetup);
