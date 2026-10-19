import os from 'os';
import { describe, it, expect, vi } from 'vitest';
import { Agent } from 'undici';

import { PodmanContainerOrchestration } from '../index.js';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  Agent: vi.fn(),
}));

describe('PodmanContainerOrchestration libpod socket', () => {
  it('connects libpod calls to the socket with ~ expanded, like dockerode', () => {
    const orchestration = new PodmanContainerOrchestration(
      '~/.nosana/podman/podman.sock',
      'all',
    );

    const expanded = `${os.homedir()}/.nosana/podman/podman.sock`;
    expect(orchestration.socketPath).toBe(expanded);
    expect(Agent).toHaveBeenCalledWith({ connect: { socketPath: expanded } });
  });
});
