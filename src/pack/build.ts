import { spawnSync } from "node:child_process";
import type { SpawnSyncOptions } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { safeEnv } from "../git.js";

export const NPM_PACK_TIMEOUT_MS = 120_000;

/**
 * Scripts that npm may run around `npm pack` or `npm publish`. `--ignore-scripts` is not trusted to stop them: npm 10
 * (the npm that ships with Node 22) still runs `prepare` during `npm pack --ignore-scripts`. A project that defines any
 * of them is therefore packed from a sanitized copy in which they are removed.
 */
const PACK_SCRIPTS = ["prepublish", "prepublishOnly", "prepack", "prepare", "postpack", "publish", "postpublish"];
const COPY_MAX_FILES = 50_000;
const COPY_MAX_BYTES = 256 * 1024 * 1024;

type Manifest = Record<string, unknown>;

/** The project's package.json as an object, or null when it is missing, unreadable or not a JSON object. */
function readManifest(cwd: string): Manifest | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Manifest) : null;
  } catch {
    return null;
  }
}

function definesPackScripts(manifest: Manifest): boolean {
  const scripts = manifest.scripts;
  return typeof scripts === "object" && scripts !== null && PACK_SCRIPTS.some((k) => k in (scripts as Manifest));
}

/**
 * True when npm's `workspaces` patterns name the folder `path` (relative, with `/`). Only plain names, `*` and `**` are understood; any other
 * pattern counts as no match, so a file is at worst reported that npm would leave out, never the other way round.
 */
function namedByWorkspaces(workspaces: unknown, path: string): boolean {
  const patterns: unknown = Array.isArray(workspaces) ? workspaces : (workspaces as Manifest | null | undefined)?.packages;
  if (!Array.isArray(patterns) || path.split("/").some((part) => part.startsWith(".") || part === "node_modules")) return false;
  let named = false;
  for (const given of patterns) {
    if (typeof given !== "string") continue;
    const pattern = given.replace(/^!/, "").replace(/^(?:\.?\/)+/, "").replace(/\/+$/, "");
    if (!/^[\w@.*/-]+$/.test(pattern)) {
      if (given.startsWith("!")) return false;
      continue;
    }
    const source = pattern
      .split("/")
      .map((part) => (part === "**" ? "(?:[^/]+/)*" : `${part.replace(/[\\^$.|?+()[\]{}-]/g, "\\$&").replace(/\*+/g, "[^/]*")}/`))
      .join("");
    if (new RegExp(`^${source}$`).test(`${path}/`)) named = !given.startsWith("!");
  }
  return named;
}

/** The monorepo folder above `project` whose package.json lists it as a workspace, or null. */
export function workspaceRoot(project: string): string | null {
  for (let dir = dirname(resolve(project)); ; dir = dirname(dir)) {
    if (namedByWorkspaces(readManifest(dir)?.workspaces, relative(dir, resolve(project)).split(sep).join("/"))) return dir;
    if (dir === dirname(dir)) return null;
  }
}

const IGNORE_FILES = [".npmignore", ".gitignore"];

/** The folders from a monorepo's top down to the one that holds `project`, when any of them has ignore files; npm applies those too. */
function ignoreFolders(project: string): string[] {
  const root = workspaceRoot(project);
  if (root === null) return [];
  const folders: string[] = [];
  for (let dir = dirname(resolve(project)); ; dir = dirname(dir)) {
    folders.unshift(dir);
    if (dir === root) break;
  }
  return folders.some((dir) => IGNORE_FILES.some((name) => existsSync(join(dir, name)))) ? folders : [];
}

/**
 * Copies the project into `dst` without `.git`, any `node_modules` folder (the top-level one is linked back so bundled
 * dependencies are still packed) or symbolic links, and writes a package.json with the pack-time scripts removed. The
 * project itself is never changed. Returns false when the project is larger than the copy limits.
 */
function copySanitized(src: string, dst: string, manifest: Manifest): boolean {
  let files = 0;
  let bytes = 0;
  const walk = (rel: string): boolean => {
    for (const entry of readdirSync(join(src, rel), { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const st = lstatSync(join(src, path));
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        mkdirSync(join(dst, path));
        if (!walk(path)) return false;
      } else if (st.isFile()) {
        files++;
        bytes += st.size;
        if (files > COPY_MAX_FILES || bytes > COPY_MAX_BYTES) return false;
        copyFileSync(join(src, path), join(dst, path));
      }
    }
    return true;
  };
  if (!walk("")) return false;
  const scripts = { ...(manifest.scripts as Manifest) };
  for (const key of PACK_SCRIPTS) delete scripts[key];
  writeFileSync(join(dst, "package.json"), JSON.stringify({ ...manifest, scripts }, null, 2) + "\n");
  const modules = join(src, "node_modules");
  if (existsSync(modules)) {
    try {
      symlinkSync(realpathSync(modules), join(dst, "node_modules"), "junction");
    } catch {
      // without the link only bundled dependencies are missing from the package
    }
  }
  return true;
}

/**
 * Runs `npm pack` for the project in `cwd` and writes the tarball into `destDir`, which must already exist.
 *
 * npm starts in an empty folder and is given the project's path. Started in the project, it would read the project's `.npmrc`, look at its
 * workspaces and let its `packageManager` field choose the npm that runs; each of those can run the project's code, `--ignore-scripts` or
 * not. Nothing is published, npm stays offline, and its output is discarded so no text from the project or from npm reaches the report.
 * Returns the tarball path, or null when npm is missing, fails, times out or produced anything other than exactly one .tgz.
 */
export function runNpmPack(cwd: string, destDir: string, timeoutMs: number = NPM_PACK_TIMEOUT_MS): string | null {
  try {
    if (!statSync(cwd).isDirectory()) return null;
    // Some npm versions look upward for a project. Only the folder that was asked for may be packed, never a parent.
    if (!statSync(join(cwd, "package.json")).isFile()) return null;
    // npm leaves out bundled dependencies when a folder on the way is a link, as the temporary folder's is on macOS.
    cwd = realpathSync(cwd);
  } catch {
    return null;
  }
  const manifest = readManifest(cwd);
  if (manifest === null) return null;
  let work: string | null = null;
  try {
    work = realpathSync(mkdtempSync(join(tmpdir(), "lg-packsrc-")));
    const start = join(work, "empty");
    mkdirSync(start);
    const above = ignoreFolders(cwd);
    // npm 9 on Windows reads # and % in a path as in a web address and could pack another folder, so such a project is copied too.
    if (above.length === 0 && !definesPackScripts(manifest) && !/[#%]/.test(cwd)) {
      writeFileSync(join(start, "package.json"), "{}\n");
      return spawnPack(start, cwd, destDir, timeoutMs, cwd);
    }
    // A copy without pack-time scripts. For a package inside a monorepo it lies as deep under `start` as the original under the
    // monorepo's top, with the same ignore files on the way and that one workspace, so npm leaves out the same files.
    let folder = start;
    for (const dir of above) {
      for (const name of IGNORE_FILES) if (existsSync(join(dir, name))) copyFileSync(join(dir, name), join(folder, name));
      folder = join(folder, "w");
      mkdirSync(folder);
    }
    const copy = above.length === 0 ? join(work, "copy") : folder;
    const workspace = relative(start, copy).split(sep).join("/");
    writeFileSync(join(start, "package.json"), JSON.stringify(above.length === 0 ? {} : { name: "start", private: true, workspaces: [workspace] }));
    mkdirSync(copy, { recursive: true });
    if (!copySanitized(cwd, copy, manifest)) return null;
    return spawnPack(start, above.length === 0 ? copy : null, destDir, timeoutMs, cwd, workspace);
  } catch {
    return null;
  } finally {
    if (work !== null) rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** The environment for npm: nothing an outer `npx` handed over (it can come from the project's `.npmrc`), and no choice by the project for corepack. */
function npmEnv(project: string): NodeJS.ProcessEnv {
  const inherited = Object.keys(process.env).filter((key) => /^npm_/i.test(key));
  return safeEnv(project, {
    ...Object.fromEntries(inherited.map((key) => [key, undefined])),
    npm_config_ignore_scripts: "true",
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_logs_max: "0",
    COREPACK_ENABLE_PROJECT_SPEC: "0",
    COREPACK_ENV_FILE: "0",
    COREPACK_ENABLE_NETWORK: "0",
  });
}

/**
 * Runs `npm pack --ignore-scripts` in the folder `start` for the package at `path`, or for `start`'s one workspace when `path` is null, and
 * returns the single tarball path, or null. `project` is the folder that was asked for; no program is taken from it.
 */
function spawnPack(start: string, path: string | null, destDir: string, timeout: number, project: string, workspace = ""): string | null {
  const env = npmEnv(project);
  const which = path === null ? `--workspace=${workspace}` : "--workspaces=false";
  const options = { cwd: start, timeout, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] } satisfies SpawnSyncOptions;
  // The trailing dot keeps npm from taking a folder called x.tgz for a tarball.
  const spec = path === null ? null : join(path, sep) + ".";
  let result;
  if (process.platform === "win32") {
    // Node refuses to start .cmd files directly, so npm goes through the command interpreter. The two paths go in as variables inside
    // quotes: a folder name can't hold a quote, and cmd.exe does not look inside them for & or % again.
    const line = `"npm pack ${spec === null ? "" : '"%LG_PACK_PATH%" '}--ignore-scripts ${which} --prefix . --pack-destination "%LG_PACK_OUT%""`;
    result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/v:off", "/s", "/c", line], {
      ...options,
      windowsVerbatimArguments: true,
      env: { ...env, LG_PACK_PATH: spec ?? "", LG_PACK_OUT: resolve(destDir) },
    });
  } else {
    result = spawnSync("npm", ["pack", ...(spec === null ? [] : [spec]), "--ignore-scripts", which, "--prefix", ".", "--pack-destination", resolve(destDir)], { ...options, env });
  }
  if (result.error || result.status !== 0) return null;
  try {
    const tarballs = readdirSync(destDir).filter((n) => n.endsWith(".tgz"));
    return tarballs.length === 1 ? join(destDir, tarballs[0]!) : null;
  } catch {
    return null;
  }
}
