import { describe, it, expect } from 'vitest';

import { selectContainerOrchestrationProvider } from '../selectContainerOrchestration.js';

describe('selectContainerOrchestrationProvider', () => {
  it('throws for podman with SEV-SNP', () => {
    expect(() =>
      selectContainerOrchestrationProvider(
        'podman',
        '/var/run/docker.sock',
        'all',
        'SEV-SNP',
      ),
    ).toThrow('Custom runtimes are only supported with the Docker provider.');
  });

  it('passes SEV-GUEST through to podman', () => {
    const orchestration = selectContainerOrchestrationProvider(
      'podman',
      '/var/run/docker.sock',
      'all',
      'SEV-GUEST',
    );
    expect(orchestration.name).toBe('podman');
    expect(orchestration.teeRuntime).toBe('SEV-GUEST');
  });

  it('passes the TEE runtime through to docker', () => {
    const orchestration = selectContainerOrchestrationProvider(
      'docker',
      '/var/run/docker.sock',
      'all',
      'SEV-SNP',
    );
    expect(orchestration.teeRuntime).toBe('SEV-SNP');
  });
});
