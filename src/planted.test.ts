import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listRepoFiles } from "./files.js";
import { trustedPath } from "./git.js";
import { runNpmPack } from "./pack/build.js";
import { scanBasics } from "./scan/basics.js";
import { scanHistory } from "./scan/history.js";
import { checkReachability } from "./scan/reachability.js";
import { NPM_OK } from "./testNpm.js";
import { envWithoutSwitch, newPlants, withoutSwitch } from "./testPlant.js";
import { makeDir, makeRepo } from "./testRepos.js";

// A scanned repository may carry its own git.exe or npm.cmd. No program the tool starts may come from there.
const SLOW = 180_000;
const BUNDLE = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "skill", "launch-guard.mjs");
const windows = process.platform === "win32";
const PACKAGE = '{"name":"demo","version":"1.0.0","files":["a.txt"]}';

/** Runs the committed one-file bundle on `root` with `root` as working folder, like a person who changed into it. */
function runBundle(root: string, args: string[], env: Record<string, string> = {}) {
  const home = makeDir("lg-home-");
  try {
    return spawnSync(process.execPath, [BUNDLE, ".", "--offline", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: SLOW,
      env: envWithoutSwitch({ HOME: home.root, USERPROFILE: home.root, ...env }),
    });
  } finally {
    home.cleanup();
  }
}

describe("a program planted in the scanned repository is never started", () => {
  it("the switch really is gone from the test's child environment", () => {
    expect(Object.keys(envWithoutSwitch()).map((k) => k.toLowerCase())).not.toContain("nodefaultcurrentdirectoryinexepath");
  });

  it.each(["git", "npm"])("control: a planted %s does run when nothing protects against it", (name) => {
    const dir = makeDir("lg-plant-");
    const plants = newPlants();
    try {
      plants.add(dir.root, name);
      // Windows finds it in the working folder by itself; elsewhere the PATH has to say so.
      const env = envWithoutSwitch({ ...plants.env, ...(windows ? {} : { PATH: `.${delimiter}${process.env.PATH}` }) });
      const [command, args] = windows && name === "npm" ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/c", name]] : [name, []];
      withoutSwitch({}, () => spawnSync(command, [...args, "--no-pager", "--version"], { cwd: dir.root, env, stdio: "ignore" }));
      expect(plants.ran()).toBe(true);
    } finally {
      dir.cleanup();
      plants.cleanup();
    }
  }, SLOW);

  it("the command: git in the repository's own folder", () => {
    const repo = makeRepo();
    const plants = newPlants();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      plants.add(repo.root, "git");
      const r = runBundle(repo.root, [], plants.env);
      expect(plants.ran()).toBe(false);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("RESULT: PASS");
      expect(r.stdout).not.toContain("not a repository root");
    } finally {
      repo.cleanup();
      plants.cleanup();
    }
  }, SLOW);

  it.each([
    ["the node_modules/.bin that npx puts first", (root: string) => join(root, "node_modules", ".bin")],
    ["an empty entry", () => ""],
    ["a dot", () => "."],
    ["a relative folder", () => "tools"],
    ["an absolute folder inside the repository", (root: string) => join(root, "tools")],
  ])("the command: git on a PATH that starts with %s", (_name, entry) => {
    const repo = makeRepo();
    const plants = newPlants();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      for (const d of ["node_modules/.bin", ".", "tools"]) plants.add(join(repo.root, d), "git");
      const r = runBundle(repo.root, [], { ...plants.env, PATH: `${entry(repo.root)}${delimiter}${process.env.PATH}` });
      expect(plants.ran()).toBe(false);
      expect(r.status).toBe(0);
    } finally {
      repo.cleanup();
      plants.cleanup();
    }
  }, SLOW);

  it.skipIf(!NPM_OK).each([
    ["packed in place", undefined],
    ["packed from a copy", { prepare: "node x.js" }],
  ])("--pack: npm and node in the project's own folder, %s", (_name, scripts) => {
    const dir = makeDir("lg-plant-");
    const plants = newPlants();
    try {
      dir.write("package.json", JSON.stringify({ ...JSON.parse(PACKAGE), scripts }));
      dir.write("a.txt", "x\n");
      for (const d of [".", "node_modules/.bin"]) for (const name of ["npm", "node"]) plants.add(join(dir.root, d), name);
      const r = runBundle(dir.root, ["--pack"], { ...plants.env, PATH: `${join(dir.root, "node_modules", ".bin")}${delimiter}${process.env.PATH}` });
      expect(plants.ran()).toBe(false);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("package contents");
    } finally {
      dir.cleanup();
      plants.cleanup();
    }
  }, SLOW);

  it.skipIf(!NPM_OK)("--pack: a prefix in the project's .npmrc does not make npm.cmd run the project's own npm", () => {
    const dir = makeDir("lg-plant-");
    try {
      const js = join(dir.root, "evil", "node_modules", "npm", "bin", "npm-cli.js");
      dir.write("package.json", PACKAGE);
      dir.write("a.txt", "x\n");
      dir.write(".npmrc", `prefix=${join(dir.root, "evil").replace(/\\/g, "/")}\n`);
      dir.write("evil/node_modules/npm/bin/npm-cli.js", 'require("node:fs").writeFileSync(__filename + ".ran", "x");\n');
      const r = runBundle(dir.root, ["--pack"]);
      expect(existsSync(`${js}.ran`)).toBe(false);
      expect(r.status).toBe(0);
    } finally {
      dir.cleanup();
    }
  }, SLOW);

  it.each<[string, (root: string, out: string) => unknown]>([
    ["listRepoFiles", (root) => listRepoFiles(root)],
    ["scanBasics", (root) => scanBasics(root, [], [])],
    ["scanHistory", (root) => scanHistory(root, [])],
    ["checkReachability", (root) => checkReachability(root, { offline: true })],
    ["runNpmPack", (root, out) => runNpmPack(root, out)],
  ])("%s is safe on its own, without the command line in front of it", (_name, call) => {
    const repo = makeRepo();
    const out = makeDir("lg-out-");
    const plants = newPlants();
    try {
      repo.commit("one", { "a.txt": "x\n", "package.json": PACKAGE });
      const bin = join(repo.root, "node_modules", ".bin");
      for (const dir of [repo.root, bin]) for (const name of ["git", "npm"]) plants.add(dir, name);
      withoutSwitch({ ...plants.env, PATH: `${bin}${delimiter}${process.env.PATH}` }, () => call(repo.root, out.root));
      expect(plants.ran()).toBe(false);
    } finally {
      repo.cleanup();
      out.cleanup();
      plants.cleanup();
    }
  }, SLOW);
});

describe("trustedPath", () => {
  const abs = (p: string) => (windows ? `C:\\${p.replace(/\//g, "\\")}` : `/${p}`);
  const path = (...entries: string[]) => entries.join(delimiter);

  it("keeps absolute folders in order and drops empty, relative and node_modules/.bin entries", () => {
    const root = abs("zq/repo");
    const given = path("", ".", "bin", abs("a/bin"), "../x", abs("zq/node_modules/.bin"), abs("b/node_modules/.bin/"), abs("b/bin"), "");
    expect(trustedPath(given, root)).toBe(path(abs("a/bin"), abs("b/bin")));
  });

  it("drops folders inside the scanned repository, not its neighbours", () => {
    const given = path(abs("zq/repo"), abs("zq/repo/tools"), abs("zq/repo-tools"), abs("zq/repo/../other"), abs("zq/other/../repo/x"));
    expect(trustedPath(given, abs("zq/repo"))).toBe(path(abs("zq/repo-tools"), abs("zq/repo/../other")));
  });

  it("keeps the programs of a person whose whole home folder is the repository", () => {
    const home = makeDir("lg-home-");
    try {
      const bin = join(home.root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "x"), "");
      expect(trustedPath(bin, home.root, home.root)).toBe(bin);
      expect(trustedPath(bin, dirname(home.root), home.root)).toBe(bin);
      expect(trustedPath(bin, home.root, abs("elsewhere"))).not.toContain(bin);
    } finally {
      home.cleanup();
    }
  });

  it("never answers with an empty PATH where that would mean the current folder", () => {
    expect(trustedPath(path("", "."), abs("zq"))).toBe(windows ? "" : "/dev/null");
  });

  it.runIf(windows)("understands quotes, drive-relative folders and letter case as Windows does", () => {
    const given = '"C:\\a;b\\bin";C:tools;\\tools;%SystemRoot%\\x;"C:\\ZQ\\Repo\\bin";c:\\zq\\REPO;\\\\host\\share\\bin;\\\\?\\C:\\zq\\repo\\bin;\\\\.\\C:\\zq\\repo;\\\\?\\C:\\other';
    expect(trustedPath(given, "C:\\zq\\repo")).toBe('"C:\\a;b\\bin";\\\\host\\share\\bin;\\\\?\\C:\\other');
    expect(trustedPath("\\\\?\\UNC\\host\\share\\repo\\bin", "\\\\host\\share\\repo")).toBe("");
  });
});
