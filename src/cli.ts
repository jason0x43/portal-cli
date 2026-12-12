#!/usr/bin/env bun
import { Command, InvalidArgumentError, Option } from "@commander-js/extra-typings";
import { ciSetup } from "./commands/ci.ts";
import { deploy } from "./commands/deploy.ts";
import { doctor } from "./commands/doctor.ts";
import { gate } from "./commands/gate.ts";
import { init } from "./commands/init.ts";
import { labels } from "./commands/labels.ts";
import { outdated, rollbackUpdate, update } from "./commands/update.ts";
import { upgradeServer } from "./commands/upgrade.ts";
import {
  disable,
  enable,
  envList,
  envSet,
  envUnset,
  list,
  logs,
  remove,
  restart,
  rollback,
  status,
} from "./commands/manage.ts";
import { existsSync } from "node:fs";
import {
  CONFIG_FILE,
  ConfigError,
  DEFAULT_HOST,
  DEFAULT_ROOT,
  loadConfig,
} from "./config.ts";
import { CommandError, Remote } from "./remote.ts";
import {
  DeployError,
  resolveTarget,
  type Target,
  type TargetOptions,
} from "./server.ts";
import { red } from "./ui.ts";
import pkg from "../package.json";

/**
 * The server for commands that aren't about one service. Uses portal.toml's
 * host and root if there is one, but doesn't need it.
 */
async function serverRemote(opts: {
  config?: string;
  host?: string;
  root?: string;
}): Promise<Remote> {
  const config = existsSync(opts.config ?? CONFIG_FILE)
    ? await loadConfig(opts.config)
    : undefined;
  return new Remote(
    opts.host ?? config?.host ?? DEFAULT_HOST,
    opts.root ?? config?.root ?? DEFAULT_ROOT,
  );
}

/**
 * Run `action` on each named service, or on the one that portal.toml or
 * --service picks if none are named.
 */
async function eachService(
  names: string[],
  options: TargetOptions,
  action: (target: Target) => Promise<void>,
) {
  for (const service of names.length > 0 ? names : [options.service]) {
    await action(await resolveTarget({ ...options, service }));
  }
}

function positiveSeconds(value: string): number {
  const seconds = Number(value);
  if (!(seconds > 0)) {
    throw new InvalidArgumentError("must be a positive number of seconds");
  }
  return seconds;
}

const program = new Command()
  .name("portal")
  .description("Deploy docker services to the portal server")
  .version(pkg.version, "-v, --version")
  .option("-c, --config <path>", "config file (default: ./portal.toml)")
  .option("-s, --service <name>", "act on a service without its portal.toml")
  .option(
    "--host <host>",
    `ssh host (default: portal), or "local" to run on this machine (e.g. from a timer on the server)`,
  )
  .option("--root <path>", "server config dir (default: ~/server)")
  .configureOutput({ outputError: (str, write) => write(red(str)) });

program
  .command("init")
  .description("Create a portal.toml for this project")
  .option("--name <name>", "service name")
  .option("--domain <domain>", "domain to route to the service")
  .option("--port <port>", "port the container listens on")
  .option("--static <dir>", "serve a directory of static files")
  .option("--image <ref>", "run a prebuilt image")
  .option("--force", "overwrite an existing portal.toml")
  .action((opts) => init(opts));

program
  .command("ls")
  .alias("list")
  .description("List every service on the server")
  .action(async (_opts, cmd) => list(await serverRemote(cmd.optsWithGlobals())));

program
  .command("outdated")
  .description("List newer versions of the infrastructure and service images, without updating")
  .action(async (_opts, cmd) => outdated(await serverRemote(cmd.optsWithGlobals())));

program
  .command("update")
  .description("Update the shared infrastructure (cloudflared, caddy)")
  .option("--rollback", "switch back to the images the last update replaced")
  .action(async (opts, cmd) => {
    const remote = await serverRemote(cmd.optsWithGlobals());
    return opts.rollback ? rollbackUpdate(remote) : update(remote);
  });

const ci = program
  .command("ci")
  .description("Set up CI deploys for the service");

ci.command("setup")
  .description(
    "Give the project's GitHub repository what the portal action needs: a deploy key locked to this service, the secrets and variables, and a Tailscale federated identity",
  )
  .option("--repo <owner/name>", "the GitHub repository (default: the origin remote's)")
  .option("--rotate-key", "replace the deploy key even if the server has one")
  .option("--tag <tag>", "tag for the job's ephemeral tailnet node", "tag:ci")
  .action(async (opts, cmd) => {
    const globals = cmd.optsWithGlobals();
    const config = await loadConfig(globals.config);
    if (globals.host) config.host = globals.host;
    if (globals.root) config.root = globals.root;
    await ciSetup(config, {
      repo: opts.repo,
      rotateKey: opts.rotateKey,
      tag: opts.tag,
      configPath: globals.config,
    });
  });

program
  .command("upgrade-server")
  .description("Move the server's portal-cli (which CI deploys run) to the newest release")
  .argument("[tag]", "a specific release instead, e.g. v0.11.0")
  .action(async (tag, _opts, cmd) =>
    upgradeServer(await serverRemote(cmd.optsWithGlobals()), { version: tag }),
  );

program
  .command("deploy")
  .description("Build, upload, and start the service")
  .option("--image <ref>", "deploy a prebuilt image instead of building")
  .option("--registry-user <user>", "registry login user (default: $GITHUB_ACTOR)")
  .addOption(
    new Option("--registry-token <token>", "registry login token").env(
      "PORTAL_REGISTRY_TOKEN",
    ),
  )
  .option(
    "--timeout <seconds>",
    "how long to wait for the container (default: 60)",
    positiveSeconds,
  )
  .option("--dry-run", "print the generated files without deploying")
  .action(async (opts, cmd) => {
    const globals = cmd.optsWithGlobals();
    const config = await loadConfig(globals.config);
    const { host, root } = globals;
    if (host) config.host = host;
    if (root) config.root = root;
    return deploy(config, opts);
  });

program
  .command("gate")
  .description(
    "Deploy from CI: the forced command for a CI key on the server (reads $SSH_ORIGINAL_COMMAND and JSON on stdin)",
  )
  .action(async (_opts, cmd) => {
    const { service, root } = cmd.optsWithGlobals();
    if (!service) {
      throw new DeployError("gate needs --service, the one service this key deploys");
    }
    return gate({
      service,
      root,
      command: process.env.SSH_ORIGINAL_COMMAND,
      readInput: () => Bun.stdin.text(),
    });
  });

program
  .command("status")
  .description("Show the container, image tags, and route")
  .action(async (_opts, cmd) => status(await resolveTarget(cmd.optsWithGlobals())));

program
  .command("logs")
  .description("Show service logs")
  .option("-f, --follow", "follow log output")
  .option("-n, --tail <lines>", "number of lines to show (default: 100)")
  .action(async (opts, cmd) => logs(await resolveTarget(cmd.optsWithGlobals()), opts));

program
  .command("restart")
  .description("Restart the service")
  .action(async (_opts, cmd) => restart(await resolveTarget(cmd.optsWithGlobals())));

program
  .command("disable")
  .description("Stop services and keep them stopped, even through deploys, until enabled")
  .argument("[services...]", "service names (default: this project's)")
  .action((names, _opts, cmd) => eachService(names, cmd.optsWithGlobals(), disable));

program
  .command("enable")
  .description("Start disabled services and restore their routes")
  .argument("[services...]", "service names (default: this project's)")
  .action((names, _opts, cmd) => eachService(names, cmd.optsWithGlobals(), enable));

const env = program
  .command("env")
  .description("Manage the service's server-side environment variables");

env
  .command("list", { isDefault: true })
  .description("List the variables")
  .option("--show", "show values, not just names")
  .action(async (opts, cmd) => envList(await resolveTarget(cmd.optsWithGlobals()), opts));

env
  .command("set")
  .description("Set variables (a bare KEY reads the value from stdin)")
  .usage("[options] KEY=VALUE... (or KEY with the value on stdin)")
  .argument("<assignments...>", "KEY=VALUE or KEY")
  .option("--no-restart", "don't restart the service")
  .action(async (assignments, opts, cmd) =>
    envSet(await resolveTarget(cmd.optsWithGlobals()), assignments, opts),
  );

env
  .command("unset")
  .description("Remove variables")
  .usage("[options] KEY...")
  .argument("<keys...>")
  .option("--no-restart", "don't restart the service")
  .action(async (keys, opts, cmd) =>
    envUnset(await resolveTarget(cmd.optsWithGlobals()), keys, opts),
  );

program
  .command("rollback")
  .description("Switch back to the previous (or given) image")
  .argument("[tag]")
  .action(async (tag, _opts, cmd) => rollback(await resolveTarget(cmd.optsWithGlobals()), tag));

program
  .command("remove")
  .description("Stop the service and remove its config")
  .option("--purge", "also remove its data and .env")
  .option("-y, --yes", "don't ask for confirmation")
  .action(async (opts, cmd) => remove(await resolveTarget(cmd.optsWithGlobals()), opts));

program
  .command("labels")
  .description("Print the labels portal adds to images it builds, for a build done elsewhere such as in CI")
  .action(async (_opts, cmd) => labels(await loadConfig(cmd.optsWithGlobals().config)));

program
  .command("doctor")
  .description("Check the config, Dockerfile, server, and service")
  .option("--fix", "label the Dockerfile's base image and update the CI action")
  .action((_opts, cmd) => doctor(cmd.optsWithGlobals()));

try {
  if (process.argv.length <= 2) {
    program.help();
  }
  await program.parseAsync();
} catch (err) {
  const known =
    err instanceof ConfigError ||
    err instanceof DeployError ||
    err instanceof CommandError;
  console.error(red(`error: ${known ? (err as Error).message : String((err as Error).stack ?? err)}`));
  process.exit(1);
}
