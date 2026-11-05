import { Option } from 'commander';

export const configOption = new Option(
  '-c, --config <path>',
  'Config path (to store the flows database and other config)',
).default('~/.nosana/');
