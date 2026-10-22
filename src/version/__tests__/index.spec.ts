import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  pkg: { name: '@nosana/node', version: '1.1.50' },
  distTags: {} as Record<string, string> | undefined,
}));

vi.mock('../../static/index.js', () => ({ pkg: fake.pkg }));
vi.mock('../registry.js', () => ({ fetchDistTags: async () => fake.distTags }));
vi.mock('../../exitCodes.js', () => ({
  // Never resolves, as the real one never does: the process exits.
  requestExit: vi.fn(() => new Promise<never>(() => undefined)),
  requestInstall: vi.fn(async () => undefined),
}));

import { requestExit, requestInstall } from '../../exitCodes.js';
import { leaveForVersion, newerVersion, validateCLIVersion } from '../index.js';

describe('newerVersion', () => {
  beforeEach(() => {
    fake.pkg.version = '1.1.50';
    fake.distTags = { latest: '1.1.50', next: '1.1.51-rc' };
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('is the release on latest when it is newer, by patch, minor or major', async () => {
    fake.distTags = { latest: '1.1.51' };
    expect(await newerVersion()).toBe('1.1.51');
    fake.distTags = { latest: '1.2.0' };
    expect(await newerVersion()).toBe('1.2.0');
    fake.distTags = { latest: '2.0.0' };
    expect(await newerVersion()).toBe('2.0.0');
  });

  it('is nothing while latest is this version or older', async () => {
    expect(await newerVersion()).toBeUndefined();
    fake.distTags = { latest: '1.1.49' };
    expect(await newerVersion()).toBeUndefined();
    fake.distTags = { latest: '1.0.60' };
    expect(await newerVersion()).toBeUndefined();
  });

  it('follows next for a release candidate', async () => {
    fake.pkg.version = '1.1.51-rc';
    fake.distTags = { latest: '1.1.50', next: '1.1.52-rc' };
    expect(await newerVersion()).toBe('1.1.52-rc');
    fake.distTags = { latest: '1.1.50', next: '1.1.51-rc' };
    expect(await newerVersion()).toBeUndefined();
  });

  it('is nothing for a dev build, and when the registry cannot be read', async () => {
    fake.pkg.version = '0.0.0';
    fake.distTags = { latest: '1.1.51' };
    expect(await newerVersion()).toBeUndefined();

    fake.pkg.version = '1.1.50';
    fake.distTags = undefined;
    expect(await newerVersion()).toBeUndefined();
  });
});

describe('leaveForVersion', () => {
  beforeEach(() => {
    fake.pkg.version = '1.1.50';
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('has the wrapper install the version, then leaves for it', async () => {
    vi.mocked(requestInstall).mockResolvedValue({
      type: 'installed',
      version: '1.1.51',
      ok: true,
    });

    const leaving = leaveForVersion('1.1.51', true);
    await vi.waitFor(() => expect(requestExit).toHaveBeenCalled());

    expect(requestInstall).toHaveBeenCalledWith('1.1.51');
    expect(requestExit).toHaveBeenCalledWith({
      type: 'update',
      inJobLoop: true,
      requestedVersion: '1.1.51',
    });
    expect(vi.mocked(requestInstall).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(requestExit).mock.invocationCallOrder[0],
    );
    void leaving;
  });

  it('leaves all the same when the wrapper does not install on request', async () => {
    vi.mocked(requestInstall).mockResolvedValue(undefined);

    void leaveForVersion('1.1.51', false);
    await vi.waitFor(() => expect(requestExit).toHaveBeenCalled());

    expect(requestExit).toHaveBeenCalledWith({
      type: 'update',
      inJobLoop: false,
      requestedVersion: '1.1.51',
    });
  });

  it('stays when the wrapper would not install it', async () => {
    vi.mocked(requestInstall).mockResolvedValue({
      type: 'installed',
      version: '1.1.51',
      ok: false,
      error: 'pinned',
    });

    await leaveForVersion('1.1.51', true);

    expect(requestExit).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('pinned'));
  });
});

describe('validateCLIVersion', () => {
  beforeEach(() => {
    fake.pkg.version = '1.1.50';
    fake.distTags = { latest: '1.1.51' };
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('leaves for a newer release', async () => {
    void validateCLIVersion(true);
    await vi.waitFor(() => expect(requestExit).toHaveBeenCalled());

    expect(requestExit).toHaveBeenCalledWith({
      type: 'update',
      inJobLoop: true,
      requestedVersion: '1.1.51',
    });
  });

  it('defers the seeded version’s check to the job loop', async () => {
    process.env.NOSANA_NODE_INITIAL_VERSION = '1.1.50';
    try {
      await validateCLIVersion();
      expect(requestInstall).not.toHaveBeenCalled();

      void validateCLIVersion(true);
      await vi.waitFor(() => expect(requestExit).toHaveBeenCalled());
    } finally {
      delete process.env.NOSANA_NODE_INITIAL_VERSION;
    }
  });
});
