import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig } from "../src/config.ts";

const base = {
  name: "worthy",
  domain: "worthy.jason0x43.dev",
  port: 3000,
  build: true,
};

function parse(overrides: Record<string, unknown>) {
  return parseConfig({ ...base, ...overrides }, "/project");
}

function errorOf(raw: Record<string, unknown>) {
  try {
    parseConfig(raw, "/project");
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected a ConfigError");
}

describe("parseConfig", () => {
  test("applies defaults", () => {
    const config = parse({});
    expect(config).toMatchObject({
      name: "worthy",
      domains: ["worthy.jason0x43.dev"],
      port: 3000,
      host: "portal",
      root: "~/server",
      hardened: false,
      source: {
        kind: "build",
        context: ".",
        dockerfile: "Dockerfile",
        args: {},
      },
      compose: {},
      dir: "/project",
    });
  });

  test("accepts a build table and multiple domains", () => {
    const config = parse({
      domain: ["a.tmpdir.dev", "b.tmpdir.dev"],
      build: { context: "server", target: "prod", args: { VERSION: 2 } },
    });
    expect(config.domains).toEqual(["a.tmpdir.dev", "b.tmpdir.dev"]);
    expect(config.source).toEqual({
      kind: "build",
      context: "server",
      dockerfile: "Dockerfile",
      target: "prod",
      args: { VERSION: "2" },
    });
  });

  test("static sites take no port", () => {
    const config = parseConfig(
      { name: "tmpdir-dev", domain: "tmpdir.dev", static: "dist" },
      "/p",
    );
    expect(config.source).toEqual({ kind: "static", dir: "dist", immutable: [], ignore: [] });
    expect(config.port).toBe(8080);

    const spa = parseConfig(
      {
        name: "app",
        domain: "app.tmpdir.dev",
        static: {
          dir: "build",
          fallback: "index.html",
          immutable: ["assets/**"],
          ignore: ["*.md"],
        },
      },
      "/p",
    );
    expect(spa.source).toEqual({
      kind: "static",
      dir: "build",
      fallback: "index.html",
      immutable: ["assets/**"],
      ignore: ["*.md"],
    });

    expect(
      errorOf({ name: "x", domain: "x.tmpdir.dev", static: { dir: "d", ignore: "*.md" } }),
    ).toContain("static.ignore must be an array");
    expect(errorOf({ ...base, build: undefined, static: "dist" })).toContain(
      "port does not apply",
    );
  });

  test("requires exactly one source", () => {
    expect(errorOf({ ...base, image: "ghcr.io/x/y" })).toContain(
      "exactly one of",
    );
    expect(errorOf({ ...base, build: undefined })).toContain("exactly one of");
  });

  test("reports every problem at once", () => {
    const message = errorOf({ name: "Bad Name", domain: "nope", port: 0 });
    expect(message).toContain("name is required");
    expect(message).toContain('invalid domain "nope"');
    expect(message).toContain("port is required");
    expect(message).toContain("exactly one of");
  });

  test("rejects unknown keys", () => {
    expect(errorOf({ ...base, prot: 3000 })).toContain('unknown key "prot"');
  });

  test("rejects [env] and compose environment settings", () => {
    expect(errorOf({ ...base, env: { NODE_ENV: "production" } })).toContain(
      "[env] is no longer supported",
    );
    const message = errorOf({
      ...base,
      compose: { environment: { A: "1" }, env_file: ["other.env"] },
    });
    expect(message).toContain("compose.environment is not allowed");
    expect(message).toContain("compose.env_file is not allowed");
  });

  test("rejects published ports", () => {
    expect(errorOf({ ...base, compose: { ports: ["8080:3000"] } })).toContain(
      "compose.ports is not allowed",
    );
  });

  test("rejects named volumes and paths outside the service dir", () => {
    const message = errorOf({
      ...base,
      compose: { volumes: ["cache:/cache", "../shared:/shared", "/etc:/etc"] },
    });
    expect(message).toContain('"cache:/cache"');
    expect(message).toContain('"../shared:/shared"');
    expect(message).toContain('"/etc:/etc"');
  });

  test("allows bind mounts under the service dir", () => {
    const config = parse({
      compose: {
        volumes: [
          "./uploads:/uploads",
          { type: "bind", source: "./x", target: "/x" },
        ],
      },
    });
    expect(config.compose.volumes).toHaveLength(2);
  });

  test("rejects paths that climb out of the service dir", () => {
    const message = errorOf({
      ...base,
      compose: {
        volumes: [
          "./../../etc:/host-etc",
          "./data/../../x:/x",
          { type: "bind", source: "./../y", target: "/y" },
          { type: "volume", source: "./z", target: "/z" },
        ],
      },
    });
    expect(message).toContain('"./../../etc:/host-etc"');
    expect(message).toContain('"./data/../../x:/x"');
    expect(message).toContain('"source":"./../y"');
    expect(message).toContain('"type":"volume"');
  });

  test("rejects fields portal manages", () => {
    expect(errorOf({ ...base, compose: { image: "nginx" } })).toContain(
      "compose.image is managed by portal",
    );
    const message = errorOf({
      ...base,
      compose: { user: "0:0", cap_drop: [], security_opt: [] },
    });
    expect(message).toContain("compose.user is managed by portal");
    expect(message).toContain("compose.cap_drop is managed by portal");
    expect(message).toContain("compose.security_opt is managed by portal");
  });

  test("rejects anything that isn't on the allowlist", () => {
    const message = errorOf({
      ...base,
      compose: {
        privileged: true,
        cap_add: ["SYS_ADMIN"],
        devices: ["/dev/sda"],
        pid: "host",
        sysctls: { "net.ipv4.ip_forward": 1 },
      },
    });
    for (const key of ["privileged", "cap_add", "devices", "pid", "sysctls"]) {
      expect(message).toContain(`compose.${key} is not allowed`);
    }
  });

  test("allows the settings services use", () => {
    const config = parse({
      compose: {
        command: ["start"],
        healthcheck: { test: ["CMD", "true"], interval: "30s" },
        read_only: true,
        tmpfs: ["/tmp"],
        mem_limit: "512m",
        pids_limit: 256,
        labels: { "app.tier": "web" },
      },
    });
    expect(Object.keys(config.compose)).toHaveLength(7);
  });

  test("rejects turning off read_only and reserved labels", () => {
    const message = errorOf({
      ...base,
      compose: {
        read_only: false,
        labels: ["portal.image=evil", "com.docker.compose.project=other"],
      },
    });
    expect(message).toContain("compose.read_only can only be true");
    expect(message).toContain("can't set portal.image");
    expect(message).toContain("can't set com.docker.compose.project");
  });
});
