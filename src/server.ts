import { existsSync } from "node:fs";
import {
  CONFIG_FILE,
  ConfigError,
  DEFAULT_HOST,
  DEFAULT_ROOT,
  loadConfig,
  type Config,
} from "./config.ts";
import {
  CADDY_NETWORKS_PATH,
  renderCaddyNetworks,
  SERVICE_NETWORK_LABEL,
  serviceNetwork,
  servicePath,
} from "./compose.ts";
import { q, Remote, type RunOptions, type RunResult } from "./remote.ts";
import { dim, spin } from "./ui.ts";

export const CADDYFILE = "/etc/caddy/Caddyfile";

export const sitePath = (name: string) => `caddy/sites/${name}.caddy`;
export const envPath = (name: string) => `services/${name}/.env`;

/**
 * Marks a disabled service. It holds the service's real Caddy route while a
 * 503 route stands in for it, so `enable` can put it back without the
 * project's portal.toml.
 */
export const disabledPath = (name: string) => `services/${name}/disabled`;

export function isDisabled(remote: Remote, name: string): Promise<boolean> {
  return remote.exists(disabledPath(name));
}

/**
 * Recreate the service's container so it picks up a new image, compose file
 * or .env, and wait for it to come up. A disabled service's container is only
 * created, so it stays stopped until `portal enable`. Returns whether the
 * container was started.
 */
export async function recreateService(
  remote: Remote,
  name: string,
  { timeout }: { timeout?: number } = {},
): Promise<boolean> {
  if (await isDisabled(remote, name)) {
    await serviceCompose(remote, name, "create --force-recreate", { inherit: true });
    return false;
  }
  await serviceCompose(remote, name, "up -d --force-recreate", { inherit: true });
  await waitForService(remote, name, { timeout });
  return true;
}

/** `docker compose` for a service's own project (services/<name>/compose.yaml). */
export function serviceCompose(
  remote: Remote,
  name: string,
  args: string,
  options?: RunOptions,
): Promise<RunResult> {
  return remote.exec(`docker compose -f ${q(servicePath(name))} ${args}`, options);
}

export interface TargetOptions {
  config?: string;
  service?: string;
  host?: string;
  root?: string;
}

export interface Target {
  name: string;
  remote: Remote;
  config?: Config;
}

/**
 * Work out which service a command applies to: from portal.toml if there is
 * one, with --service, --host, and --root taking precedence.
 */
export async function resolveTarget(options: TargetOptions): Promise<Target> {
  const path = options.config ?? CONFIG_FILE;
  let config: Config | undefined;
  if (options.config || existsSync(path)) {
    config = await loadConfig(path);
  }
  const name = options.service ?? config?.name;
  if (!name) {
    throw new ConfigError(
      `no ${CONFIG_FILE} here; pass --service <name> to pick a service`,
    );
  }
  const remote = new Remote(
    options.host ?? config?.host ?? DEFAULT_HOST,
    options.root ?? config?.root ?? DEFAULT_ROOT,
  );
  return { name, remote, config: config?.name === name ? config : undefined };
}

export class DeployError extends Error {}

/**
 * Wait until the service's container is running and stays up: healthy if it
 * has a healthcheck, otherwise running for a few seconds without restarting.
 * On failure, prints the container's recent logs.
 */
export async function waitForService(
  remote: Remote,
  name: string,
  options: { timeout?: number; settle?: number } = {},
): Promise<void> {
  const state = await spin(`waiting for ${name}`, pollService(remote, name, options));
  if (state === undefined) {
    return;
  }
  console.error(dim(`--- last logs for ${name} ---`));
  await remote.exec(`docker logs --tail 40 ${q(name)}`, {
    inherit: true,
    allowFail: true,
  });
  throw new DeployError(`${name} didn't come up (last state: ${state})`);
}

/** Poll the container until it's up, or return the last state it was in. */
async function pollService(
  remote: Remote,
  name: string,
  { timeout = 60, settle = 5 }: { timeout?: number; settle?: number },
): Promise<string | undefined> {
  const deadline = Date.now() + timeout * 1000;
  let firstRestartCount: number | undefined;
  let runningSince: number | undefined;
  let state = "unknown";

  while (Date.now() < deadline) {
    const result = await remote.exec(
      `docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' ${q(name)}`,
      { allowFail: true },
    );
    const [status = "missing", health = "none", restarts = "0"] = result.stdout
      .trim()
      .split(" ");
    const restartCount = Number(restarts);
    firstRestartCount ??= restartCount;
    state = health === "none" ? status : `${status} (${health})`;

    if (
      ["exited", "dead", "restarting"].includes(status) ||
      health === "unhealthy" ||
      restartCount > firstRestartCount
    ) {
      break;
    }
    if (status === "running" && health === "healthy") {
      return;
    }
    if (status === "running" && health === "none") {
      runningSince ??= Date.now();
      if (Date.now() - runningSince >= settle * 1000) {
        return;
      }
    }
    await Bun.sleep(1000);
  }
  return state;
}

// ---------------------------------------------------------------- user namespaces

/** The uid services run as inside their containers (see DEFAULT_USER) */
export const CONTAINER_UID = 1000;

/**
 * The host uid that container uid 0 maps to when Docker runs with
 * userns-remap, or undefined if it doesn't. Docker keeps a remapped
 * daemon's storage in a directory named after the base, such as
 * /var/lib/docker/165536.165536.
 */
export async function userNamespaceBase(remote: Remote): Promise<number | undefined> {
  const result = await remote.exec(`docker info --format '{{.DockerRootDir}}'`, {
    allowFail: true,
  });
  return remapBase(result.stdout.trim());
}

/** The uid base in a remapped Docker root dir, e.g. /var/lib/docker/165536.165536. */
export function remapBase(rootDir: string): number | undefined {
  const match = /\/(\d+)\.\d+$/.exec(rootDir);
  return match ? Number(match[1]) : undefined;
}

/** The host uid a service's processes run as, if Docker remaps uids. */
export async function remappedServiceUid(remote: Remote): Promise<number | undefined> {
  const base = await userNamespaceBase(remote);
  return base === undefined ? undefined : base + CONTAINER_UID;
}

/**
 * With userns-remap, a service's processes aren't the host user that owns
 * its data directory. Give their host uid access through ACLs on the
 * directory, and default ACLs so files they create stay readable by the
 * owner (for backups). Returns a problem to warn about, if any.
 */
export async function grantDataAccess(
  remote: Remote,
  name: string,
): Promise<string | undefined> {
  const uid = await remappedServiceUid(remote);
  if (uid === undefined) {
    return undefined;
  }
  const dir = q(`services/${name}/data`);
  const result = await remote.exec(
    [
      `command -v setfacl >/dev/null || exit 3`,
      `getfacl -p ${dir} 2>/dev/null | grep -q '^user:${uid}:rwx' && exit 0`,
      `setfacl -m u:${uid}:rwx,d:u:${uid}:rwx,d:u:$(id -u):rwx ${dir}`,
    ].join("\n"),
    { allowFail: true },
  );
  if (result.code === 3) {
    return `setfacl isn't installed on the server, so ${name} may not be able to write services/${name}/data (install the acl package)`;
  }
  if (result.code !== 0) {
    return `couldn't give ${name} access to services/${name}/data: ${result.stderr.trim()}`;
  }
  return undefined;
}

/** Whether the service's processes can write its data directory. */
export async function hasDataAccess(remote: Remote, name: string, uid: number): Promise<boolean> {
  const dir = q(`services/${name}/data`);
  const result = await remote.exec(
    `[ "$(stat -c %u ${dir})" = ${uid} ] || getfacl -p ${dir} 2>/dev/null | grep -q '^user:${uid}:rwx'`,
    { allowFail: true },
  );
  return result.code === 0;
}

// ---------------------------------------------------------------- networks

/** Create the service's network if it doesn't exist yet. */
export async function ensureServiceNetwork(remote: Remote, name: string): Promise<void> {
  const network = serviceNetwork(name);
  await remote.exec(
    `docker network inspect ${q(network)} >/dev/null 2>&1 || docker network create --label ${q(`${SERVICE_NETWORK_LABEL}=${name}`)} ${q(network)} >/dev/null`,
  );
}

/** The service networks portal has created, sorted. */
export async function serviceNetworks(remote: Remote): Promise<string[]> {
  const result = await remote.exec(
    `docker network ls --filter ${q(`label=${SERVICE_NETWORK_LABEL}`)} --format '{{.Name}}'`,
  );
  return result.stdout.split("\n").filter(Boolean).sort();
}

/** The running Caddy container's id, or undefined if there isn't one. */
async function caddyContainer(remote: Remote): Promise<string | undefined> {
  const result = await remote.compose("ps -q caddy", { allowFail: true });
  return result.stdout.trim().split("\n")[0] || undefined;
}

/** The networks a container is connected to. */
export async function containerNetworks(remote: Remote, container: string): Promise<string[]> {
  const result = await remote.exec(
    `docker inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' ${q(container)}`,
    { allowFail: true },
  );
  return result.stdout.split("\n").filter(Boolean);
}

/**
 * Bring Caddy in line with the service networks: rewrite the root project's
 * compose.override.yaml so a recreated Caddy joins them all, and connect the
 * running Caddy to any it isn't on yet, so it needn't be recreated. Returns
 * a problem to warn about, if Caddy couldn't be connected.
 */
export async function syncCaddyNetworks(remote: Remote): Promise<string | undefined> {
  const networks = await serviceNetworks(remote);
  const content = networks.length > 0 ? renderCaddyNetworks(networks) : undefined;
  if ((await remote.readFile(CADDY_NETWORKS_PATH)) !== content) {
    if (content === undefined) {
      await remote.removeFile(CADDY_NETWORKS_PATH);
    } else {
      await remote.writeFile(CADDY_NETWORKS_PATH, content);
    }
  }

  const caddy = await caddyContainer(remote);
  if (!caddy) {
    return "Caddy isn't running, so it couldn't join the service's network; it joins when it starts";
  }
  const joined = new Set(await containerNetworks(remote, caddy));
  for (const network of networks.filter((n) => !joined.has(n))) {
    await remote.exec(`docker network connect ${q(network)} ${q(caddy)}`);
  }
  return undefined;
}

/** Disconnect Caddy from the service's network and remove it. */
export async function removeServiceNetwork(remote: Remote, name: string): Promise<void> {
  const network = serviceNetwork(name);
  const caddy = await caddyContainer(remote);
  if (caddy) {
    await remote.exec(`docker network disconnect ${q(network)} ${q(caddy)}`, {
      allowFail: true,
    });
  }
  await remote.exec(`docker network rm ${q(network)} >/dev/null 2>&1 || true`);
  await syncCaddyNetworks(remote);
}

/**
 * Write a Caddy site snippet and reload Caddy. If the new config doesn't
 * validate, the previous snippet is put back. Returns false if nothing changed.
 */
export async function updateSite(
  remote: Remote,
  name: string,
  content: string | undefined,
): Promise<boolean> {
  const path = sitePath(name);
  const previous = await remote.readFile(path);
  if (previous === content) {
    return false;
  }

  if (content === undefined) {
    await remote.removeFile(path);
  } else {
    await remote.writeFile(path, content);
  }

  const validate = await remote.compose(
    `exec -T caddy caddy validate --config ${CADDYFILE} --adapter caddyfile`,
    { allowFail: true },
  );
  if (validate.code !== 0) {
    if (previous === undefined) {
      await remote.removeFile(path);
    } else {
      await remote.writeFile(path, previous);
    }
    throw new DeployError(
      `Caddy rejected the new site config, so it was reverted:\n  ${caddyErrors(validate.stderr) || validate.stderr.trim()}`,
    );
  }

  await remote.compose(
    `exec -T caddy caddy reload --config ${CADDYFILE} --adapter caddyfile`,
  );
  return true;
}

/** Pull the messages out of Caddy's JSON error log lines. */
export function caddyErrors(output: string): string {
  return output
    .split("\n")
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line) as { level?: string; msg?: string };
        return entry.level === "error" && entry.msg ? [entry.msg] : [];
      } catch {
        return /^Error:/.test(line) ? [line] : [];
      }
    })
    .join("\n  ");
}
