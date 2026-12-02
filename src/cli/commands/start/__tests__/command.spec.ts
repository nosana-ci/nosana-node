import { startNodeCommand } from '../command.js';

import { startNode } from '../action.js';

vi.mock('../action.js', () => ({
  startNode: vi.fn(),
}));

describe('startNodeCommand', () => {
  const mock_start_node_action = vi.fn();
  const parseArgs = ['node', 'start', 'market address'];

  beforeEach(() => {
    mock_start_node_action.mockReset();
    (startNode as any).mockImplementation(mock_start_node_action);
  });

  it('should call startNode action', () => {
    startNodeCommand.parse(parseArgs);
    expect(mock_start_node_action).toHaveBeenCalledTimes(1);
  });

  it('should set start node args', () => {
    startNodeCommand.parse(parseArgs);
    expect(startNodeCommand.args[0]).toBe('market address');
  });

  it('should have 15 options', () => {
    expect(startNodeCommand.options.length).toBe(15);
  });

  it.each([
    ['--network', '-n', 'mainnet'],
    ['--rpc', undefined, undefined],
    ['--wallet', '-w', '~/.nosana/nosana_key.json'],
    ['--config', '-c', '~/.nosana/'],
    ['--port', '-p', 5001],
    ['--podman', '--docker', '~/.nosana/podman/podman.sock'],
    ['--gpu', undefined, 'all'],
    ['--trusted-execution-runtime', undefined, undefined],
    ['--cores', undefined, undefined],
    ['--ram', undefined, undefined],
    ['--disk', undefined, undefined],
    ['--gpu-power-limit', undefined, undefined],
    ['--vm', undefined, undefined],
    ['--cvm', undefined, undefined],
  ])('should have %s option', (long, short, defaultValue) => {
    const option = startNodeCommand.options.find((i) => i.long === long);
    expect(option?.long).toBe(long);
    expect(option?.short).toBe(short);
    expect(option?.defaultValue).toBe(defaultValue);
  });
});
