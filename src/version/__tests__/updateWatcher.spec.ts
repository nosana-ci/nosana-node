import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../index.js', () => ({
  newerVersion: vi.fn(async () => undefined),
  leaveForVersion: vi.fn(async () => undefined),
}));
vi.mock('../../exitCodes.js', () => ({
  requestInstall: vi.fn(async () => undefined),
}));

import { requestInstall } from '../../exitCodes.js';
import { leaveForVersion, newerVersion } from '../index.js';
import { UpdateWatcher } from '../updateWatcher.js';

const POLL_MS = 5 * 60 * 1000;

/** Whether `promise` has settled by now. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  const pending = Symbol();
  return (await Promise.race([promise, Promise.resolve(pending)])) !== pending;
}

/** A promise that never settles: a wait that goes on, or the exit that ends the process. */
const forever = <T = never>() => new Promise<T>(() => undefined);

describe('UpdateWatcher', () => {
  let watcher: UpdateWatcher;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    watcher = new UpdateWatcher();
  });

  afterEach(() => {
    watcher.stop();
    vi.useRealTimers();
  });

  it('asks the registry every five minutes, and is not ready while there is nothing', async () => {
    watcher.start();
    watcher.start();

    await vi.advanceTimersByTimeAsync(POLL_MS * 3);

    expect(newerVersion).toHaveBeenCalledTimes(3);
    expect(requestInstall).not.toHaveBeenCalled();
    expect(await settled(watcher.ready)).toBe(false);
  });

  it('has the release installed, then is ready with it and stops asking', async () => {
    vi.mocked(newerVersion).mockResolvedValue('1.1.51');
    vi.mocked(requestInstall).mockResolvedValue({
      type: 'installed',
      version: '1.1.51',
      ok: true,
    });
    watcher.start();

    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(requestInstall).toHaveBeenCalledWith('1.1.51');
    expect(await watcher.ready).toBe('1.1.51');

    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(newerVersion).toHaveBeenCalledTimes(1);
  });

  it('is ready without an install where the wrapper does not install on request', async () => {
    vi.mocked(newerVersion).mockResolvedValue('1.1.51');
    vi.mocked(requestInstall).mockResolvedValue(undefined);
    watcher.start();

    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await watcher.ready).toBe('1.1.51');
  });

  it('tries again later when the wrapper could not install it', async () => {
    vi.mocked(newerVersion).mockResolvedValue('1.1.51');
    vi.mocked(requestInstall).mockResolvedValue({
      type: 'installed',
      version: '1.1.51',
      ok: false,
      error: 'registry down',
    });
    watcher.start();

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await settled(watcher.ready)).toBe(false);

    vi.mocked(requestInstall).mockResolvedValue({
      type: 'installed',
      version: '1.1.51',
      ok: true,
    });
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(requestInstall).toHaveBeenCalledTimes(2);
    expect(await watcher.ready).toBe('1.1.51');
  });

  it('does not ask again while an install is still going', async () => {
    vi.mocked(newerVersion).mockResolvedValue('1.1.51');
    let answer!: (result: any) => void;
    vi.mocked(requestInstall).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    watcher.start();

    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(newerVersion).toHaveBeenCalledTimes(1);

    answer({ type: 'installed', version: '1.1.51', ok: true });
    expect(await watcher.ready).toBe('1.1.51');
  });

  describe('leaveDuring', () => {
    it('answers the wait while no update is ready', async () => {
      expect(await watcher.leaveDuring(Promise.resolve('run'))).toBe('run');
      expect(leaveForVersion).not.toHaveBeenCalled();
    });

    it('leaves for the update as soon as it is ready, in the job loop', async () => {
      vi.mocked(newerVersion).mockResolvedValue('1.1.51');
      vi.mocked(leaveForVersion).mockImplementation(forever);
      watcher.start();
      let waited = false;
      const wait = forever<void>().then(() => {
        waited = true;
      });

      const leaving = watcher.leaveDuring(wait);
      await vi.advanceTimersByTimeAsync(POLL_MS);

      await vi.waitFor(() => expect(leaveForVersion).toHaveBeenCalledWith('1.1.51', true));
      expect(waited).toBe(false);
      expect(await settled(leaving)).toBe(false);
    });

    it('leaves at once when the update was ready before the wait', async () => {
      vi.mocked(newerVersion).mockResolvedValue('1.1.51');
      vi.mocked(leaveForVersion).mockImplementation(forever);
      watcher.start();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await watcher.ready;

      void watcher.leaveDuring(forever());

      await vi.waitFor(() => expect(leaveForVersion).toHaveBeenCalledWith('1.1.51', true));
    });

    it('goes back to waiting when the wrapper would not install it after all', async () => {
      vi.mocked(newerVersion).mockResolvedValue('1.1.51');
      watcher.start();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      let finish!: (value: string) => void;
      const wait = new Promise<string>((resolve) => (finish = resolve));

      const leaving = watcher.leaveDuring(wait);
      await vi.waitFor(() => expect(leaveForVersion).toHaveBeenCalled());
      finish('run');

      expect(await leaving).toBe('run');
    });
  });
});
