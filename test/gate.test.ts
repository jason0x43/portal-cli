import { describe, expect, test } from "bun:test";
import {
  gateConfig,
  parseGateCommand,
  parseGateInput,
} from "../src/commands/gate.ts";
import { DeployError } from "../src/server.ts";

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    return (err as Error).message;
  }
  throw new Error("expected an error");
}

const toml = `
name = "worthy"
domain = "worthy.jason0x43.dev"
port = 3000
image = "ghcr.io/jason0x43/worthy"
`;

describe("parseGateCommand", () => {
  test("accepts deploy with an image and an optional timeout", () => {
    expect(parseGateCommand("deploy ghcr.io/jason0x43/worthy:sha-abc123")).toEqual({
      image: "ghcr.io/jason0x43/worthy:sha-abc123",
    });
    expect(
      parseGateCommand("deploy ghcr.io/a/b@sha256:0123abcd --timeout 90"),
    ).toEqual({ image: "ghcr.io/a/b@sha256:0123abcd", timeout: 90 });
  });

  test("refuses anything else", () => {
    expect(errorOf(() => parseGateCommand(undefined))).toContain(
      "not allowed: (interactive login)",
    );
    expect(errorOf(() => parseGateCommand("docker ps"))).toContain(
      "not allowed: docker ps",
    );
    expect(errorOf(() => parseGateCommand("deploy"))).toContain("not allowed");
    expect(errorOf(() => parseGateCommand("deploy a;rm -rf ~"))).toContain(
      "invalid image reference",
    );
    expect(errorOf(() => parseGateCommand("deploy a:b --root /"))).toContain(
      "unexpected arguments",
    );
    expect(errorOf(() => parseGateCommand("deploy a:b --timeout 0"))).toContain(
      "unexpected arguments",
    );
  });
});

describe("parseGateInput", () => {
  test("reads the config and registry login", () => {
    expect(
      parseGateInput(JSON.stringify({ config: toml, registryUser: "u", registryToken: "t" })),
    ).toEqual({ config: toml, registryUser: "u", registryToken: "t" });
    expect(parseGateInput(JSON.stringify({ config: toml, registryToken: "" }))).toEqual({
      config: toml,
      registryUser: undefined,
      registryToken: undefined,
    });
  });

  test("refuses anything else", () => {
    expect(errorOf(() => parseGateInput("not json"))).toContain("JSON object");
    expect(errorOf(() => parseGateInput("{}"))).toContain("JSON object");
    expect(
      errorOf(() => parseGateInput(JSON.stringify({ config: toml, registryToken: 1 }))),
    ).toContain("registryToken must be a string");
  });
});

describe("gateConfig", () => {
  test("runs locally on the server for the key's service", () => {
    const config = gateConfig(toml, "worthy", "~/server");
    expect(config.name).toBe("worthy");
    expect(config.host).toBe("local");
    expect(config.root).toBe("~/server");
  });

  test("refuses another service's config", () => {
    const message = errorOf(() => gateConfig(toml, "atuin", "~/server"));
    expect(message).toContain("this key deploys atuin");
  });

  test("refuses static sites and unsafe compose settings", () => {
    expect(
      errorOf(() =>
        gateConfig('name = "site"\ndomain = "tmpdir.dev"\nstatic = "."', "site", "~/server"),
      ),
    ).toContain("static sites");
    expect(
      errorOf(() => gateConfig(`${toml}\n[compose]\nprivileged = true\n`, "worthy", "~/server")),
    ).toContain("compose.privileged is not allowed");
  });

  test("throws errors the CLI reports cleanly", () => {
    try {
      gateConfig("not = [toml", "worthy", "~/server");
    } catch (err) {
      expect(err).toBeInstanceOf(DeployError);
    }
  });
});
