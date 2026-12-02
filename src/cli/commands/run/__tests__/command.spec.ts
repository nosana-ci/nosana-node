import { runNodeCommand } from '../command.js';

import { runJob } from '../action.js';

vi.mock('../action.js', () => ({
  runJob: vi.fn(),
}));

describe('runNodeCommand', () => {
  const mock_run_job_action = vi.fn();
  const parseArgs = ['node', 'run', 'job definition path'];

  beforeEach(() => {
    mock_run_job_action.mockReset();
    (runJob as any).mockImplementation(mock_run_job_action);
  });

  it('should call runJob action', () => {
    runNodeCommand.parse(parseArgs);
    expect(mock_run_job_action).toHaveBeenCalledTimes(1);
  });

  it('should set run job args', () => {
    runNodeCommand.parse(parseArgs);
    expect(runNodeCommand.args[0]).toBe('job definition path');
  });

  it('should have 12 options', () => {
    expect(runNodeCommand.options.length).toBe(12);
  });

  it.each([
    ['--config', '-c', '~/.nosana/'],
    ['--podman', '--docker', '~/.nosana/podman/podman.sock'],
    ['--url', undefined, undefined],
    ['--gpu', undefined, 'all'],
    ['--verbose', undefined, undefined],
    ['--wallet', '-w', '~/.nosana/nosana_key.json'],
    ['--cores', undefined, undefined],
    ['--ram', undefined, undefined],
    ['--disk', undefined, undefined],
    ['--gpu-power-limit', undefined, undefined],
    ['--vm', undefined, undefined],
    ['--cvm', undefined, undefined],
  ])('should have %s option', (long, short, defaultValue) => {
    const option = runNodeCommand.options.find((i) => i.long === long);
    expect(option?.long).toBe(long);
    expect(option?.short).toBe(short);
    expect(option?.defaultValue).toBe(defaultValue);
  });
});
