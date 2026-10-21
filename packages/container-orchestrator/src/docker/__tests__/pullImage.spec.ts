import { describe, it, expect, vi } from 'vitest';

import { DockerAuth } from '@nosana/kit';

import { DockerContainerOrchestration } from '../index.js';

/**
 * A cached image is reused unless the caller forces a pull. `force` is set for a
 * private image a different project owns, so the pull re-verifies this project's
 * credentials against the registry rather than handing it a copy it is not
 * entitled to. The owning project and public images reuse the cache.
 */

const AUTH: DockerAuth = {
  username: 'user',
  password: 'pass',
} as unknown as DockerAuth;

function makeOrchestration(cached: boolean) {
  const orchestration = new DockerContainerOrchestration(
    '/tmp/does-not-connect.sock',
    'all',
  );

  const promisePull = vi.fn(() => Promise.resolve());
  orchestration.docker = {
    hasImage: vi.fn(async () => cached),
    promisePull,
  } as unknown as typeof orchestration.docker;

  return { orchestration, promisePull };
}

describe('pullImage', () => {
  let subject: ReturnType<typeof makeOrchestration>;

  describe('when the image is already cached', () => {
    it('reuses it without going to the registry when not forced', async () => {
      subject = makeOrchestration(true);

      // Even a credentialed reference by the owning project reuses the cache.
      await subject.orchestration.pullImage('registry/private:latest', AUTH);

      expect(subject.promisePull).not.toHaveBeenCalled();
    });

    it('re-pulls when forced, re-verifying entitlement', async () => {
      subject = makeOrchestration(true);

      await subject.orchestration.pullImage(
        'registry/private:latest',
        AUTH,
        undefined,
        true,
      );

      expect(subject.promisePull).toHaveBeenCalledOnce();
      expect(subject.promisePull).toHaveBeenCalledWith(
        'registry/private:latest',
        expect.anything(),
        AUTH,
      );
    });
  });

  describe('when the image is not cached', () => {
    it('pulls it regardless of force', async () => {
      subject = makeOrchestration(false);

      await subject.orchestration.pullImage('registry/public:latest');

      expect(subject.promisePull).toHaveBeenCalledOnce();
    });
  });
});
