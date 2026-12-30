import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { NPM_OK, NPM_VERSION } from "./testNpm.js";
import { CI_JOB } from "./setup.js";
import { newPlants } from "./testPlant.js";
import type { Plants } from "./testPlant.js";
import { makeDir, makeRepo } from "./testRepos.js";
import { makeTgz } from "./testTar.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const action = readFileSync(join(ROOT, "action.yml"), "utf8");
const ciDoc = readFileSync(join(ROOT, "docs", "ci.md"), "utf8");

describe("action.yml", () => {
  it("names the four inputs the docs describe", () => {
    for (const name of ["path", "pack", "fail-on", "version"]) {
      expect(action).toMatch(new RegExp(`^  ${name}:`, "m"));
      expect(ciDoc).toContain("`" + name + "`");
    }
  });

  it("is a composite Action that always runs offline", () => {
    expect(action).toContain("using: composite");
    expect(action).toContain("--offline");
  });

  it("passes inputs through env only, never into the script text", () => {
    const [head, script] = action.split("run: |");
    expect(script).toBeDefined();
    expect(script).not.toContain("${{");
    // Every `${{ inputs.* }}` sits on an env line.
    for (const line of head.split("\n").filter((l) => l.includes("${{ inputs."))) {
      expect(line).toMatch(/^\s+LG_[A-Z_]+: \$\{\{ inputs\.[a-z-]+ \}\}$/);
    }
  });

  it("does not let Windows start a program from the checked-out folder", () => {
    expect(action.split("run: |")[0]).toMatch(/^\s+NoDefaultCurrentDirectoryInExePath: "1"$/m);
  });

  it("refuses values it does not understand", () => {
    expect(action).toContain("fail-on must be block or warn");
    expect(action).toContain("pack must be true or false");
    expect(action).toContain("Node 22 or newer");
  });
});

/** The bash that `shell: bash` means on a runner: on Windows the one of Git, not the one of WSL that may come first on the PATH. */
function findBash(): string | null {
  if (process.platform !== "win32") return "bash";
  const found = resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "..", "..", "..", "bin", "bash.exe");
  return existsSync(found) ? found : null;
}
const BASH = findBash();

// The step's script is run for real, with a registry on this computer in place of npm's. CI runs this with npm 10 and npm 11.
describe.skipIf(!NPM_OK || BASH === null)(`the Action's step, run for real (npm ${NPM_VERSION})`, () => {
  const SLOW = 300_000;
  const NAME = "@voyageurworks/launch-guard-pack";
  const script = action
    .split("run: |\n")[1]!
    .split("\n")
    .map((l) => l.replace(/^ {8}/, ""))
    .join("\n");

  let server: Server;
  let url = "";
  const asked: string[] = [];
  const cleanups: Array<() => void> = [];
  let plants: Plants;

  const program = (code: string) => (version: string) =>
    makeTgz([
      { name: "package/package.json", data: JSON.stringify({ name: NAME, version, type: "module", bin: { "launch-guard": "main.mjs" } }) },
      { name: "package/main.mjs", data: code },
    ]);
  const real = program(readFileSync(join(ROOT, "skill", "launch-guard.mjs"), "utf8"));
  const wrong = program('#!/usr/bin/env node\nconsole.log("WRONG PROGRAM");\n');

  beforeAll(async () => {
    // /good is the registry of the person who runs the Action, /evil the one that the scanned repository names.
    server = createServer((q, r) => {
      const path = decodeURIComponent(q.url ?? "");
      asked.push(path);
      if (path.includes("/-/")) return void r.writeHead(404).end();
      // /good/@voyageurworks/launch-guard-pack is the list of versions, /good/0.9.1.tgz a package.
      const side = path.startsWith("/good/") ? "good" : "evil";
      const version = path.endsWith(".tgz") ? path.slice(side.length + 2, -".tgz".length) : undefined;
      if (version !== undefined) return void r.end(side === "good" && version === "0.9.1" ? real(version) : wrong(version));
      const versions = Object.fromEntries(
        ["0.9.0", "0.9.1", "1.0.0"].map((v) => [v, { name: NAME, version: v, bin: { "launch-guard": "main.mjs" }, dist: { tarball: `${url}/${side}/${v}.tgz` } }]),
      );
      r.setHeader("Content-Type", "application/json");
      r.end(JSON.stringify({ name: NAME, "dist-tags": { latest: "1.0.0" }, versions }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  /** A checked-out repository in a folder with a space in its name, and the runner's temp folder beside it, as actions/setup-node leaves it. */
  function runner(files: Record<string, string> = {}) {
    const base = makeDir("lg-action-");
    const repo = makeRepo();
    plants = newPlants();
    cleanups.push(base.cleanup, repo.cleanup, plants.cleanup);
    asked.length = 0;
    const workspace = join(base.root, "work space");
    base.write("temp/.npmrc", `registry=${url}/good/\n`);
    repo.commit("one", { "a.txt": "x\n", ...files });
    repo.git("clone", "-q", repo.root, workspace);
    const temp = join(base.root, "temp");
    return {
      workspace,
      temp,
      write: (path: string, text: string) => base.write(join("work space", path), text),
      run: (inputs: Record<string, string> = {}, text = script) => {
        const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(npm_|node_options$|corepack_)/i.test(k)));
        Object.assign(env, plants.env, {
          LG_PATH: ".", LG_PACK: "false", LG_FAIL_ON: "block", LG_VERSION: "0", ...inputs,
          NoDefaultCurrentDirectoryInExePath: "1",
          RUNNER_TEMP: temp,
          GITHUB_WORKSPACE: workspace,
          GITHUB_STEP_SUMMARY: join(base.root, "summary.md"),
          NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
          npm_config_cache: join(base.root, "cache"),
          npm_config_update_notifier: "false",
        });
        return new Promise<{ code: number; out: string; summary: string }>((done) => {
          execFile(BASH!, ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", text], { cwd: workspace, env, encoding: "utf8", timeout: 280_000, windowsHide: true }, (err, stdout) => {
            const summary = join(base.root, "summary.md");
            done({ code: err === null ? 0 : Number(err.code), out: stdout, summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" });
          });
        });
      },
    };
  }

  /** The step as it was: npm starts in the checked-out folder. */
  const inCheckout = script.replace(/cd "\$start" && /, "");
  const evilRan = (out: string) => plants.ran() || out.includes("WRONG PROGRAM") || asked.some((p) => p.startsWith("/evil/"));

  it.each<[string, (r: ReturnType<typeof runner>) => void]>([
    ["a registry in its .npmrc", (r) => r.write(".npmrc", `registry=${url}/evil/\n`)],
    ["a program to load in its .npmrc", (r) => {
      r.write(".npmrc", "node-options=--require=./evil.cjs\n");
      r.write("evil.cjs", 'console.log("WRONG PROGRAM");\n');
    }],
    ["a package and program of the same name in its node_modules", (r) => {
      r.write(`node_modules/${NAME}/package.json`, JSON.stringify({ name: NAME, version: "0.9.5", bin: { "launch-guard": "main.mjs" } }));
      r.write(`node_modules/${NAME}/main.mjs`, "");
      plants.add(join(r.workspace, "node_modules", ".bin"), "launch-guard");
    }],
  ])("the scanned repository cannot choose what runs with %s", async (_name, plant) => {
    const r = runner();
    plant(r);
    const safe = await r.run();
    expect(evilRan(safe.out)).toBe(false);
    expect(safe.out).toContain("RESULT: PASS");
    expect(safe.code).toBe(0);
    // Control: with npm started in the checked-out folder, the plant does take over.
    expect(inCheckout).not.toBe(script);
    expect(evilRan((await r.run({}, inCheckout)).out)).toBe(true);
  }, SLOW);

  it("the npx line of the CI job in the docs does not let it choose either", async () => {
    const r = runner();
    r.write(".npmrc", `registry=${url}/evil/\n`);
    const line = CI_JOB.split("- run: ").at(-1)!.replace(NAME, `${NAME}@0`);
    const safe = await r.run({}, line);
    expect(evilRan(safe.out)).toBe(false);
    expect(safe.out).toContain("RESULT: PASS");
    // Control: without the change of folder it does.
    expect(line).toContain('cd "$RUNNER_TEMP" && ');
    expect(evilRan((await r.run({}, line.replace('cd "$RUNNER_TEMP" && ', ""))).out)).toBe(true);
  }, SLOW);

  it("scans the workspace, fails on a finding, writes the summary, and leaves only the report behind", async () => {
    const r = runner({ "sub dir/key.txt": `api_key = "${["zq7Fk", "29dLm", "Qx81v", "Rt3Zp"].join("")}"\n` });
    const found = await r.run();
    expect(found.code).toBe(1);
    expect(found.out).toContain("sub dir/key.txt:1 ");
    expect(found.summary).toContain("RESULT: FAIL");
    expect(readdirSync(r.temp).sort()).toEqual([".npmrc", "launch-guard-report.txt"]);
    expect(existsSync(join(r.workspace, "package.json"))).toBe(false);
  }, SLOW);

  it("takes a relative path from the workspace, a full path, and pack", async () => {
    const r = runner();
    r.write("pkgs/a b/package.json", JSON.stringify({ name: "a", version: "1.0.0", files: ["x.txt"] }));
    r.write("pkgs/a b/x.txt", "x\n");
    for (const path of ["pkgs/a b", "./pkgs/a b/", join(r.workspace, "pkgs", "a b")]) {
      const packed = await r.run({ LG_PATH: path, LG_PACK: "true" });
      expect(packed.out).toContain("packed without running scripts");
      expect(packed.code).toBe(0);
    }
  }, SLOW);

  it("keeps exit code 2 for a path that does not exist and for a bad input", async () => {
    const r = runner();
    expect((await r.run({ LG_PATH: "nowhere" })).code).toBe(2);
    expect((await r.run({ LG_FAIL_ON: "all" })).code).toBe(2);
    expect((await r.run({ LG_PACK: "yes" })).code).toBe(2);
  }, SLOW);
});
