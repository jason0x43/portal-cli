import { describe, expect, test } from "bun:test";
import { describeInstalled, isOutdated, isRelease } from "../src/install.ts";

describe("server install", () => {
  test("recognizes release tags", () => {
    expect(isRelease("v0.11.0")).toBe(true);
    expect(isRelease("v1.2")).toBe(false);
    expect(isRelease("v0.11.0; rm -rf ~")).toBe(false);
    expect(isRelease("main")).toBe(false);
  });

  test("is outdated when a newer release is out", () => {
    expect(isOutdated({ commit: "abc1234", tag: "v0.10.1" }, "v0.11.0")).toBe(true);
    expect(isOutdated({ commit: "abc1234", tag: "v0.11.0" }, "v0.11.0")).toBe(false);
    expect(isOutdated({ commit: "abc1234", tag: "v0.12.0" }, "v0.11.0")).toBe(false);
  });

  test("treats a checkout that isn't at a release as outdated", () => {
    const installed = { commit: "abc1234" };
    expect(isOutdated(installed, "v0.11.0")).toBe(true);
    expect(describeInstalled(installed)).toBe("commit abc1234");
  });
});

describe("userns-remap", () => {
  test("reads the uid base from a remapped Docker root dir", async () => {
    const { remapBase } = await import("../src/server.ts");
    expect(remapBase("/var/lib/docker/165536.165536")).toBe(165536);
    expect(remapBase("/var/lib/docker")).toBeUndefined();
  });
});
