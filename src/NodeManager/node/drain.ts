import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A `drain` file in the config folder asks the node to stop at the next point
 * that costs no job: before it takes a job, never during one. It is written by
 * whatever runs the node (the host agent); the node removes it when it stops,
 * so a request never outlives the stop it asked for.
 */
const drainFile = (configLocation: string) =>
  path.join(configLocation.replace(/^~/, os.homedir()), 'drain');

export function drainRequested(configLocation: string): boolean {
  return fs.existsSync(drainFile(configLocation));
}

export function clearDrain(configLocation: string): void {
  fs.rmSync(drainFile(configLocation), { force: true });
}
