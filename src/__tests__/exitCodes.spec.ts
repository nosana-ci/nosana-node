import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestInstall, WRAPPER_INSTALLS_ENV } from '../exitCodes.js';

/**
 * The node's side of asking the wrapper for an install: over the IPC channel
 * the wrapper opened, played here by `process.send` and `process.emit`.
 */
describe('requestInstall', () => {
  let send: ReturnType<typeof vi.fn>;
  const original = {
    send: process.send,
    connected: process.connected,
    env: process.env[WRAPPER_INSTALLS_ENV],
  };

  beforeEach(() => {
    send = vi.fn(() => true);
    process.send = send as any;
    Object.defineProperty(process, 'connected', { value: true, configurable: true });
    process.env[WRAPPER_INSTALLS_ENV] = 'true';
  });

  afterEach(() => {
    process.send = original.send;
    Object.defineProperty(process, 'connected', {
      value: original.connected,
      configurable: true,
    });
    if (original.env === undefined) delete process.env[WRAPPER_INSTALLS_ENV];
    else process.env[WRAPPER_INSTALLS_ENV] = original.env;
  });

  it('asks the wrapper for the version and answers with what it says', async () => {
    // The test runner listens on the channel too.
    const listeners = process.listenerCount('message');
    const result = requestInstall('1.2.3');

    expect(send).toHaveBeenCalledWith({ type: 'install', version: '1.2.3' });
    expect(process.listenerCount('message')).toBe(listeners + 1);
    process.emit('message' as any, { type: 'installed', version: '1.2.3', ok: true });

    expect(await result).toEqual({ type: 'installed', version: '1.2.3', ok: true });
    expect(process.listenerCount('message')).toBe(listeners);
  });

  it('passes on the wrapper refusing, and ignores answers about other versions', async () => {
    const result = requestInstall('1.2.3');

    process.emit('message' as any, { type: 'installed', version: '1.2.4', ok: true });
    process.emit('message' as any, { type: 'update', inJobLoop: true });
    process.emit('message' as any, {
      type: 'installed',
      version: '1.2.3',
      ok: false,
      error: 'pinned',
    });

    expect(await result).toMatchObject({ ok: false, error: 'pinned' });
  });

  it('asks nothing of a wrapper that does not install on request', async () => {
    delete process.env[WRAPPER_INSTALLS_ENV];

    expect(await requestInstall('1.2.3')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('asks nothing without a channel', async () => {
    Object.defineProperty(process, 'connected', { value: false, configurable: true });

    expect(await requestInstall('1.2.3')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('gives up waiting for an answer eventually', async () => {
    vi.useFakeTimers();
    const listeners = process.listenerCount('message');
    const result = requestInstall('1.2.3');

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

    expect(await result).toBeUndefined();
    expect(process.listenerCount('message')).toBe(listeners);
    vi.useRealTimers();
  });
});
