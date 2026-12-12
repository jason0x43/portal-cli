import { describe, expect, test } from "bun:test";
import { authorizedKeyLine, publicKeyOf, sshTarget } from "../src/commands/ci.ts";
import { parseGitHubRemote, subjectPrefix } from "../src/github.ts";
import { findIdentity, matchesSpec, type FederatedIdentity } from "../src/tailscale.ts";

describe("authorizedKeyLine", () => {
  test("locks the key to portal gate for the service", () => {
    expect(authorizedKeyLine("/home/debian", "app", "ssh-ed25519 AAAAkey ci-app\n")).toBe(
      'restrict,command="/home/debian/.bun/bin/bun /home/debian/portal-cli/src/cli.ts gate --service app" ssh-ed25519 AAAAkey ci-app',
    );
  });
});

describe("publicKeyOf", () => {
  test("finds the key in a line with options and a comment", () => {
    expect(publicKeyOf('restrict,command="x y" ssh-ed25519 AAAAkey ci-app')).toBe(
      "ssh-ed25519 AAAAkey",
    );
    expect(publicKeyOf("host.example ecdsa-sha2-nistp256 AAAAe")).toBe(
      "ecdsa-sha2-nistp256 AAAAe",
    );
    expect(publicKeyOf("# comment")).toBeUndefined();
  });
});

describe("sshTarget", () => {
  test("reads hostname and user from ssh -G", () => {
    expect(sshTarget("user debian\nhostname portal.example.ts.net\nport 22\n")).toEqual({
      hostname: "portal.example.ts.net",
      user: "debian",
    });
  });
});

describe("parseGitHubRemote", () => {
  test("handles ssh and https remotes", () => {
    expect(parseGitHubRemote("git@github.com:owner/app.git")).toBe("owner/app");
    expect(parseGitHubRemote("https://github.com/owner/app\n")).toBe("owner/app");
    expect(parseGitHubRemote("ssh://git@github.com/owner/app.git")).toBe("owner/app");
    expect(parseGitHubRemote("git@gitlab.com:owner/app.git")).toBeUndefined();
  });
});

describe("subjectPrefix", () => {
  test("uses GitHub's prefix, or the classic form for the default template", () => {
    expect(
      subjectPrefix("owner/app", { use_default: true, sub_claim_prefix: "repo:owner@1/app@2" }),
    ).toBe("repo:owner@1/app@2");
    expect(subjectPrefix("owner/app", { use_default: true })).toBe("repo:owner/app");
    expect(() =>
      subjectPrefix("owner/app", { use_default: false, include_claim_keys: ["repo", "context"] }),
    ).toThrow(/custom OIDC subject/);
  });
});

describe("findIdentity and matchesSpec", () => {
  const spec = {
    description: "portal-ci-owner-app",
    issuer: "https://token.actions.githubusercontent.com",
    subject: "repo:owner@1/app@2:ref:refs/heads/main",
    tags: ["tag:ci"],
    scopes: ["auth_keys"],
  };
  const identity = (over: Partial<FederatedIdentity>): FederatedIdentity => ({
    id: "id",
    audience: "api.tailscale.com/id",
    ...spec,
    ...over,
  });

  test("prefers the identity portal made, then the same subject, then the old subject", () => {
    const byHand = identity({
      id: "hand",
      description: "worthy",
      subject: "repo:owner/app:ref:refs/heads/main",
    });
    const other = identity({ id: "other", description: "x", subject: "repo:owner/other:ref:refs/heads/main" });
    expect(findIdentity([other, byHand], spec)).toBeUndefined();
    expect(findIdentity([other, byHand], spec, [byHand.subject])?.id).toBe("hand");
    const same = identity({ id: "same", description: "x" });
    expect(findIdentity([byHand, same], spec, [byHand.subject])?.id).toBe("same");
    const ours = identity({ id: "ours", subject: "stale" });
    expect(findIdentity([same, ours], spec)?.id).toBe("ours");
    expect(findIdentity([identity({ issuer: "https://other" })], spec)).toBeUndefined();
    expect(findIdentity([identity({ scopes: ["policy_file"] })], spec)).toBeUndefined();
  });

  test("matchesSpec ignores order but not content", () => {
    expect(matchesSpec(identity({ tags: ["tag:ci"] }), spec)).toBe(true);
    expect(matchesSpec(identity({ subject: "repo:owner/app:ref:refs/heads/main" }), spec)).toBe(false);
    expect(matchesSpec(identity({ scopes: ["auth_keys", "devices:core"] }), spec)).toBe(false);
  });
});
