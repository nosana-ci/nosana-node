import { Command } from 'commander';

import { getKit } from '../../../NodeManager/sdk/index.js';

export async function getAddress(
  options: {
    [key: string]: any;
  },
  cmd: Command,
) {
  // The SDK has to be set up for this command; its setup prints the address.
  getKit();
}
