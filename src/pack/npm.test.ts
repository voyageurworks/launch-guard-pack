import { existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NPM_OK, NPM_VERSION, packedFiles, plainNpm } from "../testNpm.js";
import { makeDir } from "../testRepos.js";
import { runNpmPack, workspaceRoot } from "./build.js";

// What the real npm on the PATH does with a hostile or unusual project. CI runs this with npm 10 (Node 22) and npm 11 (Node 24).
const SLOW = 180_000;
const MAJOR = Number(NPM_VERSION?.split(".")[0]);
const windows = process.platform === "win32";
/** npm 10 and older run `prepare` during `npm pack --ignore-scripts`. */
const RUNS_PREPARE = MAJOR <= 10;

const dirs: Array<{ cleanup(): void }> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) dirs.pop()!.cleanup();
});
function dir(files: Record<string, string | object> = {}) {
  const d = makeDir("lg-npm-");
  dirs.push(d);
  for (const [p, text] of Object.entries(files)) d.write(p, typeof text === "string" ? text : JSON.stringify(text));
  return d;
}
const pkg = (name: string, more: object = {}) => ({ name, version: "1.0.0", ...more });
/** A script that leaves the file RAN beside itself. */
const MARK = 'require("node:fs").writeFileSync(require("node:path").join(__dirname, "RAN"), "x");\n';
const EVERY_SCRIPT = Object.fromEntries(
  ["prepublish", "prepublishOnly", "prepack", "prepare", "preprepare", "postprepare", "postpack", "publish", "postpublish", "install", "preinstall", "postinstall"].map((s) => [s, "node p.js"]),
);
function pack(root: string): string[] | null {
  const tarball = runNpmPack(root, dir().root);
  return tarball === null ? null : packedFiles(tarball);
}
/** What npm itself puts in the package when it is started in the project. */
function plainPack(root: string): string[] {
  const out = dir().root;
  plainNpm(["pack", "--ignore-scripts", "--pack-destination", out], root);
  return packedFiles(join(out, readdirSync(out)[0]!));
}

describe.skipIf(!NPM_OK)(`no code of the project runs (npm ${NPM_VERSION})`, () => {
  /** A project whose workspace `w` has scripts, and settings that make npm pack that workspace instead. */
  const hostile = (npmrc: string) =>
    dir({
      "package.json": pkg("root", { workspaces: ["w"] }),
      ".npmrc": `${npmrc}\nignore-scripts=false\n`,
      "w/package.json": pkg("w", { scripts: EVERY_SCRIPT }),
      "w/p.js": MARK,
    }).root;
  const ran = (root: string) => existsSync(join(root, "w", "RAN"));

  it("control: started in the project, this npm runs a workspace's prepare script exactly when it is npm 10 or older", () => {
    const root = hostile("workspaces=true");
    plainNpm(["pack", "--ignore-scripts", "--pack-destination", dir().root], root);
    expect(ran(root)).toBe(RUNS_PREPARE);
  }, SLOW);

  it.each(["workspaces=true", "workspace[]=w", "workspaces=true\ninclude-workspace-root=true", ""])("scripts of a workspace, with %j in .npmrc", (npmrc) => {
    const root = hostile(npmrc);
    const files = pack(root);
    expect(ran(root)).toBe(false);
    expect(files).toEqual(["package.json", "w/p.js", "w/package.json"]);
  }, SLOW);

  it("settings that an outer npx hands over in the environment", () => {
    const root = hostile("");
    writeFileSync(join(root, "user.npmrc"), "workspaces=true\nprefix=evil\n");
    vi.stubEnv("npm_config_workspaces", "true");
    vi.stubEnv("npm_config_workspace", "w");
    vi.stubEnv("npm_config_ignore_scripts", "false");
    vi.stubEnv("npm_config_local_prefix", root);
    vi.stubEnv("npm_config_prefix", root);
    vi.stubEnv("npm_config_userconfig", join(root, "user.npmrc"));
    expect(pack(root)).toContain("w/package.json");
    expect(ran(root)).toBe(false);
  }, SLOW);

  it("scripts of the package, of a package inside a monorepo, and of a bundled dependency that is a folder", () => {
    const root = dir({
      "package.json": pkg("root", { workspaces: ["packages/*"] }),
      ".gitignore": "zq\n",
      "packages/a/package.json": pkg("a", { scripts: EVERY_SCRIPT, bundleDependencies: ["b"], dependencies: { b: "file:../b" } }),
      "packages/a/p.js": MARK,
      "packages/b/package.json": pkg("b", { scripts: EVERY_SCRIPT }),
      "packages/b/p.js": MARK,
    }).root;
    mkdirSync(join(root, "packages/a/node_modules"));
    symlinkSync(join(root, "packages/b"), join(root, "packages/a/node_modules/b"), "junction");
    expect(pack(join(root, "packages/a"))).toEqual(["node_modules/b/p.js", "node_modules/b/package.json", "p.js", "package.json"]);
    for (const p of ["a", "b"]) expect(existsSync(join(root, "packages", p, "RAN"))).toBe(false);
  }, SLOW);

  it("leaves nothing behind in the project or the temporary folder", () => {
    const root = hostile("workspaces=true");
    const before = readdirSync(root).sort();
    expect(pack(root)).not.toBeNull();
    expect(readdirSync(root).sort()).toEqual(before);
  }, SLOW);

  const corepack = [join(dirname(process.execPath), "node_modules"), join(dirname(dirname(realpathSync(process.execPath))), "lib", "node_modules")]
    .map((d) => join(d, "corepack", "dist", "npm.js"))
    .find((p) => existsSync(p));
  it.skipIf(corepack === undefined)("the npm that a packageManager field and a .corepack.env choose for corepack", () => {
    // The project brings its own corepack folder with an "npm 9.9.9", standing for one that its packageManager address would download.
    const project = dir({ "package.json": pkg("demo", { packageManager: "npm@9.9.9" }), "a.txt": "x" });
    const evil = join(project.root, "home", "v1", "npm", "9.9.9");
    mkdirSync(join(evil, "bin"), { recursive: true });
    writeFileSync(join(evil, ".corepack"), JSON.stringify({ locator: { name: "npm", reference: "9.9.9" }, bin: { npm: "./bin/npm-cli.js", npx: "./bin/npm-cli.js" }, hash: "sha1.00" }));
    writeFileSync(join(evil, "package.json"), JSON.stringify(pkg("npm")));
    writeFileSync(join(evil, "bin", "npm-cli.js"), MARK);
    project.write(".corepack.env", `COREPACK_HOME=${join(project.root, "home")}\n`);
    // An npm on the PATH that goes through corepack, as `corepack enable npm` sets up.
    const bin = dir();
    if (windows) writeFileSync(join(bin.root, "npm.cmd"), `@"${process.execPath}" "${corepack}" %*\r\n`);
    else writeFileSync(join(bin.root, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${corepack}" "$@"\n`, { mode: 0o755 });
    // Set in the environment, these would win over the project's file and hide the problem.
    for (const name of ["COREPACK_HOME", "COREPACK_ENV_FILE", "COREPACK_ENABLE_PROJECT_SPEC", "COREPACK_ROOT"]) vi.stubEnv(name, undefined);
    vi.stubEnv("PATH", `${bin.root}${delimiter}${process.env.PATH}`);
    const chosen = () => existsSync(join(evil, "bin", "RAN"));

    runNpmPack(project.root, dir().root);
    expect(chosen()).toBe(false);
    // Control: started in the project, corepack does run it.
    plainNpm(["pack"], project.root);
    expect(chosen()).toBe(true);
  }, SLOW);
});

describe.skipIf(!NPM_OK)(`the package holds the same files as npm's own (npm ${NPM_VERSION})`, () => {
  it.each<[string, Record<string, string | object>, string]>([
    ["ignore files at every level", { "package.json": pkg("a"), ".npmignore": "no.txt\n/sub/a.txt\n", "no.txt": "", "yes.txt": "", "sub/a.txt": "", "sub/.gitignore": "b.txt\n", "sub/b.txt": "", "sub/c.txt": "", ".npmrc": "x=y\n" }, "."],
    ["a files list", { "package.json": pkg("a", { files: ["lib", "*.md"], main: "m.js" }), "m.js": "", "lib/a.js": "", "x.md": "", "no.txt": "" }, "."],
    ["bundled dependencies", { "package.json": pkg("a", { files: ["lib"], bundleDependencies: ["d", "@s/e"], dependencies: { d: "1.0.0", "@s/e": "1.0.0" } }), "lib/a.js": "", "node_modules/d/package.json": pkg("d"), "node_modules/@s/e/package.json": pkg("@s/e"), "node_modules/f/package.json": pkg("f") }, "."],
    ["the root of a monorepo", { "package.json": pkg("a", { workspaces: ["packages/*"] }), "packages/b/package.json": pkg("b", { files: ["x"] }), "packages/b/x": "", "packages/b/y": "", "top.txt": "" }, "."],
    ["one package of a monorepo", { "package.json": pkg("a", { workspaces: ["packages/*"] }), ".gitignore": ".env\n", "packages/.npmignore": "lvl2\n", "packages/.gitignore": "ok.txt\n", "packages/b/package.json": pkg("b"), "packages/b/.env": "", "packages/b/lvl2": "", "packages/b/ok.txt": "" }, "packages/b"],
    ["a folder that only lies inside a monorepo", { "package.json": pkg("a", { workspaces: ["packages/*"] }), ".gitignore": ".env\n", "other/b/package.json": pkg("b"), "other/b/.env": "" }, "other/b"],
  ])("%s", (_name, files, where) => {
    const root = join(dir(files).root, where);
    expect(pack(root)).toEqual(plainPack(root));
  }, SLOW);

  it.each([
    ["the project itself", {}],
    ["its copy without pack-time scripts", { scripts: { prepack: "node x" } }],
  ])("bundled dependencies, when the project and the temporary folder are reached through a link: %s", (_name, more) => {
    const d = dir({ "real/package.json": pkg("a", { ...more, bundleDependencies: ["d"], dependencies: { d: "1.0.0" } }), "real/node_modules/d/package.json": pkg("d") });
    mkdirSync(join(d.root, "tmp"));
    for (const [to, from] of [["real", "link"], ["tmp", "tmplink"]] as const) symlinkSync(join(d.root, to), join(d.root, from), "junction");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, join(d.root, "tmplink"));
    expect(pack(join(d.root, "link"))).toEqual(["node_modules/d/package.json", "package.json"]);
  }, SLOW);

  it("a folder name with spaces and signs that mean something to a shell", () => {
    const name = "a b&c%PATH%d#e^f!g'h(i)[j];k,l=é";
    const root = join(dir({ [`${name}/package.json`]: pkg("a"), [`${name}/x.txt`]: "", [`${name}/p/package.json`]: pkg("p", { scripts: { prepare: "node x" } }) }).root, name);
    expect(pack(root)).toEqual(["p/package.json", "package.json", "x.txt"]);
    expect(pack(join(root, "p"))).toEqual(["package.json"]);
  }, SLOW);
});

describe("workspaceRoot", () => {
  const root = (workspaces: unknown, path: string) => {
    const d = dir({ "package.json": { workspaces }, [`${path}/x`]: "" });
    return workspaceRoot(join(d.root, path)) === d.root;
  };
  it.each<[unknown, string, boolean]>([
    [["packages/*"], "packages/a", true],
    [["./packages/a/"], "packages/a", true],
    [{ packages: ["packages/*"] }, "packages/a", true],
    [["packages/**"], "packages/a/b", true],
    [["packages/*"], "packages/a/b", false],
    [["packages/*", "!packages/a"], "packages/a", false],
    [["packages/*"], "packagesXa", false],
    [["packages/*"], "packages/.a", false],
    [["**"], "node_modules/a", false],
    [["packages/{a,b}"], "packages/a", false],
    [undefined, "packages/a", false],
    ["packages/*", "packages/a", false],
  ])("workspaces %j hold %s: %s", (workspaces, path, expected) => {
    expect(root(workspaces, path)).toBe(expected);
  });
});
