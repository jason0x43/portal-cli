import { newestTag } from "./registry.ts";
import type { Remote } from "./remote.ts";
import { ACTION_REPO } from "./workflow.ts";

/**
 * Where portal-cli is installed on the server: a clone of this repository,
 * checked out at a release tag. The CI keys' forced commands and the
 * server's update timer run it from here. A shell expression, so $HOME is
 * the server's.
 */
export const INSTALL_DIR = "$HOME/portal-cli";
const BUN = "$HOME/.bun/bin/bun";

/** A release tag, e.g. v0.11.0 */
const RELEASE_RE = /^v\d+\.\d+\.\d+$/;

export function isRelease(tag: string): boolean {
  return RELEASE_RE.test(tag);
}

let latest: Promise<string | undefined> | undefined;

/** The newest release tag of portal-cli on GitHub, fetched once per run. */
export function latestRelease(): Promise<string | undefined> {
  latest ??= (async () => {
    const response = await fetch(
      `https://api.github.com/repos/${ACTION_REPO}/tags?per_page=100`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!response.ok) {
      throw new Error(`GitHub returned ${response.status}`);
    }
    const tags = ((await response.json()) as { name: string }[]).map((t) => t.name);
    return newestTag("v0.0.0", tags.filter(isRelease));
  })();
  return latest;
}

export interface Installed {
  /** Short commit hash of the checkout */
  commit: string;
  /** The release tag it's checked out at, if it's at one */
  tag?: string;
}

/** What's installed on the server, or undefined if portal-cli isn't there. */
export async function installedVersion(remote: Remote): Promise<Installed | undefined> {
  const result = await remote.exec(
    `cd "${INSTALL_DIR}" 2>/dev/null && git rev-parse --short HEAD && { git describe --tags --exact-match HEAD 2>/dev/null || true; }`,
    { allowFail: true },
  );
  if (result.code !== 0) {
    return undefined;
  }
  const [commit = "", ...tags] = result.stdout.trim().split("\n");
  return { commit, tag: tags.find(isRelease) };
}

/** A description of an installed version, e.g. v0.11.0 or commit 1a2b3c4. */
export function describeInstalled(installed: Installed): string {
  return installed.tag ?? `commit ${installed.commit}`;
}

/** Whether `release` is newer than what's installed. A non-release checkout is never current. */
export function isOutdated(installed: Installed, release: string): boolean {
  return installed.tag === undefined || newestTag(installed.tag, [release]) !== undefined;
}

/**
 * Exit codes of the upgrade script, other than 0, for the errors it explains
 * itself.
 */
const UPGRADE_ERRORS: Record<number, string> = {
  3: `portal-cli isn't installed in ~/portal-cli on the server`,
  4: "the server's portal-cli checkout has local changes; commit or discard them first",
  5: "that tag doesn't exist in portal-cli's repository",
  6: "bun install failed, so the previous version was put back",
};

/**
 * Check out `tag` in the server's portal-cli and install its dependencies.
 * If the install fails, the previous checkout is restored.
 */
export async function installRelease(remote: Remote, tag: string): Promise<void> {
  if (!isRelease(tag)) {
    throw new Error(`${tag} isn't a release tag (vX.Y.Z)`);
  }
  const install = `"${BUN}" install --frozen-lockfile --production >/dev/null`;
  const script = [
    `cd "${INSTALL_DIR}" 2>/dev/null || exit 3`,
    `[ -z "$(git status --porcelain --untracked-files=no)" ] || exit 4`,
    "before=$(git rev-parse HEAD)",
    "git fetch -q --tags --force origin",
    `git rev-parse -q --verify "refs/tags/${tag}^{commit}" >/dev/null || exit 5`,
    `git checkout -q --detach "refs/tags/${tag}"`,
    `if ! ${install}; then git checkout -q --detach "$before"; ${install}; exit 6; fi`,
  ].join("\n");
  const result = await remote.exec(script, { allowFail: true });
  if (result.code !== 0) {
    const known = UPGRADE_ERRORS[result.code];
    throw new Error(known ?? `upgrading failed: ${result.stderr.trim()}`);
  }
}
