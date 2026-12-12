import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { servicePath } from "../compose.ts";
import type { Config } from "../config.ts";
import {
  branchSubject,
  GITHUB_OIDC_ISSUER,
  repoInfo,
  repoOf,
  setSecret,
  setVariable,
} from "../github.ts";
import { q, Remote, run } from "../remote.ts";
import { DeployError } from "../server.ts";
import {
  CLIENT_ID_ENV,
  CLIENT_SECRET_ENV,
  findIdentity,
  hasCredentials,
  matchesSpec,
  TailscaleApi,
  type IdentitySpec,
} from "../tailscale.ts";
import { bold, dim, done, step, warn } from "../ui.ts";
import pkg from "../../package.json";

export interface CiSetupOptions {
  /** owner/name, if the project's origin remote isn't the repository */
  repo?: string;
  /** Replace the deploy key even if the server already has one */
  rotateKey?: boolean;
  /** Tag for the CI job's ephemeral tailnet node */
  tag?: string;
  /** Path to the portal.toml, for the workflow hint */
  configPath?: string;
}

/** The comment that marks a service's CI key in authorized_keys */
export const keyComment = (name: string) => `ci-${name}`;

/** The authorized_keys line for a service's CI key: it can only run `portal gate`. */
export function authorizedKeyLine(home: string, name: string, publicKey: string): string {
  const [type, blob] = publicKey.trim().split(/\s+/);
  return `restrict,command="${home}/.bun/bin/bun ${home}/portal-cli/src/cli.ts gate --service ${name}" ${type} ${blob} ${keyComment(name)}`;
}

/** The public key ("type blob") in an authorized_keys line, without options or comment. */
export function publicKeyOf(line: string): string | undefined {
  const match = /(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+)\s+(\S+)/.exec(line);
  return match ? `${match[1]} ${match[2]}` : undefined;
}

/** hostname and user from `ssh -G`, as CI should connect. */
export function sshTarget(sshG: string): { hostname?: string; user?: string } {
  const field = (name: string) =>
    new RegExp(`^${name} (.+)$`, "m").exec(sshG)?.[1]?.trim();
  return { hostname: field("hostname"), user: field("user") };
}

/**
 * Set up a repository to deploy its service from CI: a deploy key that can
 * only run `portal gate` for this service, the GitHub secrets and variables
 * the portal action reads, and a Tailscale federated identity so the job can
 * reach a server whose ssh is only on the tailnet. Safe to run again: it
 * fixes what's missing or out of date and leaves the rest.
 */
export async function ciSetup(config: Config, options: CiSetupOptions = {}) {
  const { name } = config;
  if (config.source.kind === "static") {
    throw new DeployError("static sites are deployed from your machine, not CI");
  }
  const remote = new Remote(config.host, config.root);
  if (!(await remote.exists(servicePath(name)))) {
    throw new DeployError(
      `${name} isn't deployed yet; run \`portal deploy\` first (CI deploys can't create a service or its route)`,
    );
  }

  const origin = options.repo ?? (await repoOf(config.dir));
  if (!origin) {
    throw new DeployError("couldn't tell the GitHub repository from `origin`; pass --repo owner/name");
  }
  const { fullName: repo, defaultBranch } = await repoInfo(origin);
  step(`setting up ${bold(repo)} to deploy ${bold(name)}`);

  // Where CI connects: the server as this machine's ssh config reaches it
  const target = sshTarget((await run(["ssh", "-G", config.host])).stdout);
  if (!target.hostname || !target.user) {
    throw new DeployError(`couldn't read ${config.host}'s hostname and user from \`ssh -G\``);
  }
  const hostKey = await verifiedHostKey(target.hostname);

  await setupDeployKey(remote, repo, name, options.rotateKey ?? false);

  await setVariable(repo, "DEPLOY_HOST", target.hostname);
  await setVariable(repo, "DEPLOY_USER", target.user);
  await setSecret(repo, "DEPLOY_HOST_KEY", hostKey);
  done(`set DEPLOY_HOST (${target.hostname}), DEPLOY_USER and DEPLOY_HOST_KEY`);

  const tailnet = await setupTailscale(repo, defaultBranch, options.tag ?? "tag:ci");
  // The action's config input is relative to the repository root
  const top = (await run(["git", "-C", config.dir, "rev-parse", "--show-toplevel"], { allowFail: true })).stdout.trim();
  const configPath = top
    ? relative(top, resolve(options.configPath ?? join(config.dir, "portal.toml")))
    : "portal.toml";
  printWorkflowHint(configPath, tailnet);
}

/**
 * The server's ed25519 host key as a known_hosts line for `hostname`, checked
 * against this machine's known_hosts so CI trusts only a key you've accepted.
 */
async function verifiedHostKey(hostname: string): Promise<string> {
  const scanned = (
    await run(["ssh-keyscan", "-T", "10", "-t", "ed25519", hostname], { allowFail: true })
  ).stdout
    .split("\n")
    .map(publicKeyOf)
    .find(Boolean);
  if (!scanned) {
    throw new DeployError(`couldn't read ${hostname}'s ssh host key`);
  }
  const known = (await run(["ssh-keygen", "-F", hostname], { allowFail: true })).stdout
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map(publicKeyOf);
  if (!known.includes(scanned)) {
    throw new DeployError(
      `${hostname}'s host key isn't in your known_hosts; connect with \`ssh ${hostname}\` once and check its fingerprint first`,
    );
  }
  return `${hostname} ${scanned}`;
}

/**
 * Make sure the server has a CI key for the service, locked to `portal gate`,
 * and that the repository's DEPLOY_KEY secret holds it. An existing key is
 * kept (its line is rewritten if its options are out of date) unless
 * `rotate`; a new one replaces the old line.
 */
async function setupDeployKey(remote: Remote, repo: string, name: string, rotate: boolean) {
  const home = (await remote.exec(`printf %s "$HOME"`)).stdout;
  const comment = keyComment(name);
  const existing = (
    await remote.exec(`grep -E ${q(` ${comment}$`)} "$HOME/.ssh/authorized_keys" || true`)
  ).stdout
    .split("\n")
    .find(Boolean);

  let line: string;
  if (existing && !rotate) {
    const key = publicKeyOf(existing);
    if (!key) {
      throw new DeployError(`couldn't read the existing ${comment} key in authorized_keys`);
    }
    line = authorizedKeyLine(home, name, key);
    if (line === existing) {
      done(`the server already has ${comment}, locked to \`portal gate --service ${name}\``);
      return;
    }
  } else {
    const dir = mkdtempSync(join(tmpdir(), "portal-ci-"));
    try {
      const keyPath = join(dir, "key");
      await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath]);
      line = authorizedKeyLine(home, name, await Bun.file(`${keyPath}.pub`).text());
      // Set the secret before installing the key, so a failure leaves the old one working
      await setSecret(repo, "DEPLOY_KEY", await Bun.file(keyPath).text());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    done(existing ? `generated a new ${comment} key and set DEPLOY_KEY` : `generated ${comment} and set DEPLOY_KEY`);
  }

  // Replace the service's line (if any) in one move, keeping everything else
  await remote.exec(
    [
      `f="$HOME/.ssh/authorized_keys"`,
      `line=$(cat)`,
      `umask 077`,
      `{ grep -vE ${q(` ${comment}$`)} "$f" || true; printf '%s\\n' "$line"; } > "$f.portal-tmp"`,
      `mv "$f.portal-tmp" "$f"`,
    ].join("\n"),
    { input: line },
  );
  done(`installed ${comment} on the server, locked to \`portal gate --service ${name}\``);
}

/**
 * Create or update the repository's Tailscale federated identity and store
 * its client ID and audience as repository variables. Skipped, with a
 * warning, without Tailscale API credentials. Returns whether the repository
 * is set up to join the tailnet.
 */
async function setupTailscale(repo: string, branch: string, tag: string): Promise<boolean> {
  if (!hasCredentials()) {
    warn(
      `${CLIENT_ID_ENV} and ${CLIENT_SECRET_ENV} aren't set, so the Tailscale federated identity wasn't set up (needed if the server's ssh is only on the tailnet)`,
    );
    return false;
  }
  const subject = await branchSubject(repo, branch);
  const spec: IdentitySpec = {
    // Tailscale allows only some characters in descriptions
    description: `portal-ci-${repo.replace(/[^A-Za-z0-9-]/g, "-")}`.slice(0, 50),
    issuer: GITHUB_OIDC_ISSUER,
    subject,
    tags: [tag],
    scopes: ["auth_keys"],
  };
  const api = await TailscaleApi.connect();
  const existing = findIdentity(await api.federatedIdentities(), spec, [
    `repo:${repo}:ref:refs/heads/${branch}`,
  ]);

  let identity;
  if (!existing) {
    identity = await api.createIdentity(spec);
    done(`created Tailscale federated identity ${identity.id} ${dim(`(${subject})`)}`);
  } else if (!matchesSpec(existing, spec)) {
    identity = await api.updateIdentity(existing, spec);
    done(`updated Tailscale federated identity ${identity.id} ${dim(`(${subject})`)}`);
  } else {
    identity = existing;
    done(`Tailscale federated identity ${identity.id} is up to date`);
  }
  await setVariable(repo, "TS_OAUTH_CLIENT_ID", identity.id);
  await setVariable(repo, "TS_AUDIENCE", identity.audience);
  done("set TS_OAUTH_CLIENT_ID and TS_AUDIENCE");
  return true;
}

function printWorkflowHint(configPath: string, tailnet: boolean) {
  const config_ = configPath === "portal.toml" ? "" : `\n      config: ${configPath}`;
  console.error(`
The deploy job in the workflow needs:

  permissions:
    contents: read
    packages: read${tailnet ? "\n    id-token: write" : ""}
  ...
  - uses: jason0x43/portal-cli@v${pkg.version}
    with:${config_}
      image: <the image the job built>
      host: \${{ vars.DEPLOY_HOST }}
      user: \${{ vars.DEPLOY_USER }}
      ssh-key: \${{ secrets.DEPLOY_KEY }}
      known-hosts: \${{ secrets.DEPLOY_HOST_KEY }}${
        tailnet
          ? "\n      tailscale-client-id: ${{ vars.TS_OAUTH_CLIENT_ID }}\n      tailscale-audience: ${{ vars.TS_AUDIENCE }}"
          : ""
      }

\`portal doctor\` checks it.`);
}
