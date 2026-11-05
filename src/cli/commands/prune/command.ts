import { Command, Option } from 'commander';
import { configOption } from '../sharedOptions/index.js';
import { pruneResources } from './action.js';

export const nodePruneCommand = new Command('prune')
  .description('Safely prune none required images and resources.')
  .addOption(
    new Option(
      '--docker, --podman <path>',
      'Podman/Docker socket path',
    ).default('~/.nosana/podman/podman.sock'),
  )
  .addOption(configOption)
  .action(pruneResources);
