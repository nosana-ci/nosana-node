import fs from 'fs';

/**
 * Writes `data` as JSON in one step: to a file beside it, then renamed over
 * it, so a reader never sees half of it, whoever dies mid-write.
 */
export function writeJsonAtomic(file: string, data: unknown): void {
  const partial = `${file}.${process.pid}.partial`;
  fs.writeFileSync(partial, JSON.stringify(data));
  fs.renameSync(partial, file);
}

/** The JSON in `file`; undefined when it is not there or not JSON. */
export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}
