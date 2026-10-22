import chalk from 'chalk';

import { pkg } from '../static/index.js';
import { requestExit, requestInstall } from '../exitCodes.js';
import { fetchDistTags } from './registry.js';

/** Major, then minor, then patch; a `-rc` suffix does not count. */
function isNewer(candidate: string, current: string): boolean {
  const parts = (version: string) =>
    version.split('.').map((part) => parseInt(part));
  const [major, minor, patch] = parts(candidate);
  const [currentMajor, currentMinor, currentPatch] = parts(current);
  if (major !== currentMajor) return major > currentMajor;
  if (minor !== currentMinor) return minor > currentMinor;
  return patch > currentPatch;
}

/**
 * The version on this node's release channel (`next` for a release
 * candidate, `latest` otherwise) when it is newer than the one running;
 * undefined otherwise, and for a dev build. A registry that cannot be read
 * is logged and counts as no newer version.
 */
export async function newerVersion(): Promise<string | undefined> {
  if (pkg.version.startsWith('0.0.0')) {
    console.warn(chalk.yellow('Running in dev mode, skipping version check'));
    return undefined;
  }

  try {
    const distTags = await fetchDistTags(pkg.name);
    const distTag = pkg.version.includes('-rc') ? 'next' : 'latest';
    const registryLatestVersion = distTags?.[distTag];

    if (!registryLatestVersion || typeof registryLatestVersion !== 'string') {
      throw new Error('Could not retrieve valid package information from npm');
    }

    return isNewer(registryLatestVersion, pkg.version)
      ? registryLatestVersion
      : undefined;
  } catch (error: any) {
    console.log(
      `${chalk.red(
        "Failed to fetch CLI's minimum required version.",
      )}\n${error}`,
    );
    return undefined;
  }
}

/**
 * Leaves for `version`: has the wrapper install it beside this node first,
 * where the wrapper does that, so the exit costs the node's restart alone.
 * Resolves, the node running on, only when the wrapper would not install it
 * (pinned, or the registry failed it); the next check asks again.
 *
 * @param inJobLoop the process that replaces this one stays in the job loop.
 */
export async function leaveForVersion(
  version: string,
  inJobLoop: boolean,
): Promise<void> {
  console.log(
    chalk.red(
      `You are currently running Nosana CLI version ${pkg.version}. Version ${version} has been released, please update your CLI to the latest version using npm install ${pkg.name}.`,
    ),
  );

  const installed = await requestInstall(version);
  if (installed && !installed.ok) {
    console.log(
      chalk.yellow(
        `Version ${version} could not be installed${
          installed.error ? `: ${installed.error}` : ''
        }; carrying on with ${pkg.version}.`,
      ),
    );
    return;
  }

  await requestExit({ type: 'update', inJobLoop, requestedVersion: version });
}

/** @param inJobLoop the process that replaces this one stays in the job loop. */
export async function validateCLIVersion(inJobLoop = false) {
  // The version the wrapper was told to seed with, for exercising the update
  // cycle: let it reach the job loop, whose check still runs and requests the
  // update from there. The version installed then no longer matches, so its
  // startup check runs as normal.
  if (!inJobLoop && pkg.version === process.env.NOSANA_NODE_INITIAL_VERSION) {
    console.warn(
      chalk.yellow(
        `Running seeded version ${pkg.version}, deferring the version check to the job loop`,
      ),
    );
    return;
  }

  const version = await newerVersion();
  if (version) await leaveForVersion(version, inJobLoop);
}
