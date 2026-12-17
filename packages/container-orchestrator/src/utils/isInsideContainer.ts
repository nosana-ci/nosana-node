import { existsSync } from 'node:fs';

/**
 * Returns true when running inside a Docker (`/.dockerenv`) or Podman
 * (`/run/.containerenv`) container.
 */
export function isInsideContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}
