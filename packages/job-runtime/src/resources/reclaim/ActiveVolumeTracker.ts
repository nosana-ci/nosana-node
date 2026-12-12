/**
 * Reference-counted tracker of resource keys and Docker volume names currently
 * being downloaded, so live reclamation never evicts an in-flight download.
 */
export class ActiveVolumeTracker {
  private readonly counts = new Map<string, number>();

  get keys(): ReadonlySet<string> {
    return new Set(this.counts.keys());
  }

  public async track<T>(names: string[], run: () => Promise<T>): Promise<T> {
    for (const key of names) {
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    }
    try {
      return await run();
    } finally {
      for (const key of names) {
        const remaining = (this.counts.get(key) ?? 1) - 1;
        if (remaining <= 0) this.counts.delete(key);
        else this.counts.set(key, remaining);
      }
    }
  }
}
