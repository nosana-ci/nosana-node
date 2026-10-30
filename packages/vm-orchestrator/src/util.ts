import fs from 'fs/promises';

/** What a thrown value says about itself. */
export interface ErrorDetails {
  message: string;
  /** The errno code (`EEXIST`, `ESRCH`, ...) of a system error. */
  code?: string;
}

/** Resolve after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve once `promise` settles or `ms` elapses, whichever comes first. */
export function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

/** Does anything exist at `target`? */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** The message and errno code of a thrown value, whatever was thrown. */
export function describeError(error: unknown): ErrorDetails {
  if (!(error instanceof Error)) return { message: String(error) };
  const { code } = error as NodeJS.ErrnoException;
  return { message: error.message, code };
}
