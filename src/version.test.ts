import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "./cli.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("--version", () => {
  it("prints the version in package.json and scans nothing", async () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    for (const flag of ["--version", "-v"]) {
      const out: string[] = [];
      expect(await main([flag], { out: (s: string) => out.push(s), err: () => {} })).toBe(0);
      expect(out.join("")).toBe(`${pkg.version}\n`);
    }
  });
});

it("the Claude Code plugin has the version of the package", () => {
  const read = <T>(file: string) => JSON.parse(readFileSync(join(root, file), "utf8")) as T;
  const { version } = read<{ version: string }>("package.json");
  expect(read<{ version: string }>(".claude-plugin/plugin.json").version).toBe(version);
  expect(read<{ plugins: { version: string }[] }>(".claude-plugin/marketplace.json").plugins.map((p) => p.version)).toEqual([version]);
});
