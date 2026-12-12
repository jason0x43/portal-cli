import { renderSite } from "../compose.ts";
import { DEFAULT_ROOT, isRecord, parseConfig, type Config } from "../config.ts";
import { LOCAL_HOST, Remote } from "../remote.ts";
import { DeployError, disabledPath, sitePath } from "../server.ts";
import { deploy } from "./deploy.ts";

/**
 * `portal gate` is the forced command for a CI deploy key, in the server's
 * authorized_keys:
 *
 *   restrict,command="… portal gate --service worthy" ssh-ed25519 … ci-worthy
 *
 * It runs on the server, so the key can do nothing but deploy that one
 * service. The ssh command is `deploy <image> [--timeout <seconds>]`, and
 * stdin is a JSON object: { config, registryUser?, registryToken? }, where
 * config is the text of the service's portal.toml.
 *
 * The portal.toml comes from the app's repository, so it's trusted no further
 * than validation allows ([compose] is limited to an allowlist), and it can't
 * change the service's Caddy route: domains, port and [caddy] extra must
 * match what's deployed. Route changes, and a service's first deploy, are
 * done with `portal deploy` from a trusted machine.
 */

export interface GateCommand {
  image: string;
  timeout?: number;
}

export interface GateInput {
  config: string;
  registryUser?: string;
  registryToken?: string;
}

const IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,511}$/;
const MAX_INPUT = 1024 * 1024;

/** Parse the ssh command a CI key sent ($SSH_ORIGINAL_COMMAND). */
export function parseGateCommand(command: string | undefined): GateCommand {
  const words = (command ?? "").trim().split(/\s+/).filter(Boolean);
  const usage = "expected: deploy <image> [--timeout <seconds>]";
  if (words[0] !== "deploy" || words.length < 2) {
    throw new DeployError(
      `not allowed: ${command?.trim() || "(interactive login)"}; ${usage}`,
    );
  }
  const image = words[1]!;
  if (!IMAGE_REF_RE.test(image)) {
    throw new DeployError(`invalid image reference ${JSON.stringify(image)}`);
  }
  const rest = words.slice(2);
  if (rest.length === 0) {
    return { image };
  }
  const seconds = Number(rest[1]);
  if (rest.length !== 2 || rest[0] !== "--timeout" || !(seconds > 0)) {
    throw new DeployError(`unexpected arguments: ${rest.join(" ")}; ${usage}`);
  }
  return { image, timeout: seconds };
}

/** Parse the JSON a CI key sent on stdin. */
export function parseGateInput(text: string): GateInput {
  if (text.length > MAX_INPUT) {
    throw new DeployError("input is too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DeployError("stdin must be a JSON object with config");
  }
  if (!isRecord(value) || typeof value.config !== "string") {
    throw new DeployError("stdin must be a JSON object with config");
  }
  for (const key of ["registryUser", "registryToken"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      throw new DeployError(`${key} must be a string`);
    }
  }
  return {
    config: value.config,
    registryUser: (value.registryUser as string | undefined) || undefined,
    registryToken: (value.registryToken as string | undefined) || undefined,
  };
}

/**
 * Parse the portal.toml CI sent and check it's for this key's service. Runs
 * locally on the server, under the given root.
 */
export function gateConfig(text: string, service: string, root: string): Config {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (err) {
    throw new DeployError(`portal.toml: ${(err as Error).message}`);
  }
  // There's no project directory on the server; nothing is built here
  const config = parseConfig(raw, "/nonexistent");
  if (config.name !== service) {
    throw new DeployError(
      `this key deploys ${service}, but the portal.toml is for ${config.name}`,
    );
  }
  if (config.source.kind === "static") {
    throw new DeployError("static sites can't be deployed from CI");
  }
  config.host = LOCAL_HOST;
  config.root = root;
  return config;
}

/**
 * Refuse a route change. A disabled service's real route is in its disabled
 * file; its site file holds the 503 stand-in.
 */
export async function checkRoute(remote: Remote, config: Config) {
  const current =
    (await remote.readFile(disabledPath(config.name))) ??
    (await remote.readFile(sitePath(config.name)));
  if (current === undefined) {
    throw new DeployError(
      `${config.name} isn't deployed yet; deploy it once with \`portal deploy\` from a trusted machine`,
    );
  }
  if (renderSite(config) !== current) {
    throw new DeployError(
      `this deploy would change ${config.name}'s Caddy route (domain, port or [caddy] extra); deploy route changes with \`portal deploy\` from a trusted machine`,
    );
  }
}

export async function gate(options: {
  service: string;
  root?: string;
  command: string | undefined;
  /** Reads stdin; called only once the command is allowed */
  readInput: () => Promise<string>;
}) {
  // Check the command before reading stdin, so a refused command (or a login
  // that sends no input) fails at once instead of waiting for EOF
  const command = parseGateCommand(options.command);
  const input = parseGateInput(await options.readInput());
  const config = gateConfig(input.config, options.service, options.root ?? DEFAULT_ROOT);
  await checkRoute(new Remote(config.host, config.root), config);
  await deploy(config, {
    image: command.image,
    registryUser: input.registryUser,
    registryToken: input.registryToken,
    timeout: command.timeout,
  });
}
