import {
  describeInstalled,
  installedVersion,
  installRelease,
  isOutdated,
  isRelease,
  latestRelease,
} from "../install.ts";
import type { Remote } from "../remote.ts";
import { DeployError } from "../server.ts";
import { bold, done, step } from "../ui.ts";

/**
 * Move the server's portal-cli to a release: the newest one, or `version`.
 * The CI keys' forced commands and the server's update timer run that copy.
 */
export async function upgradeServer(remote: Remote, { version }: { version?: string } = {}) {
  if (version !== undefined && !isRelease(version)) {
    throw new DeployError(`${version} isn't a release tag (vX.Y.Z)`);
  }
  const installed = await installedVersion(remote);
  if (!installed) {
    throw new DeployError(`portal-cli isn't installed in ~/portal-cli on ${remote.host}`);
  }

  const target = version ?? (await latestRelease());
  if (!target) {
    throw new DeployError("couldn't find a portal-cli release on GitHub");
  }
  if (installed.tag === target) {
    done(`${remote.host} already has portal-cli ${bold(target)}`);
    return;
  }
  if (version === undefined && !isOutdated(installed, target)) {
    done(
      `${remote.host} has portal-cli ${bold(describeInstalled(installed))}, which isn't older than ${target}`,
    );
    return;
  }

  step(`moving ${remote.host} from portal-cli ${describeInstalled(installed)} to ${target}`);
  try {
    await installRelease(remote, target);
  } catch (err) {
    throw new DeployError((err as Error).message);
  }
  done(`${remote.host} has portal-cli ${bold(target)}`);
}
