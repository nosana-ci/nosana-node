/** Serializes async operations per logical key while allowing unrelated keys in parallel. */
export class KeyedAsyncLock {
  private readonly locks = new Map<string, Promise<void>>();

  public async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous ? previous.then(() => current) : current;
    this.locks.set(key, chained);
    if (previous) await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }
}
