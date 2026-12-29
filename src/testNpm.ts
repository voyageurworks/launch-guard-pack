import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractTarball } from "./pack/tar.js";
import { makeDir } from "./testRepos.js";

/** Test helper only (excluded from the build): the npm on the PATH, started the plain way, with nothing of the tool's own protection. */
export function plainNpm(args: string[], cwd: string, env: Record<string, string> = {}) {
  const windows = process.platform === "win32";
  const command = windows ? (process.env.ComSpec ?? "cmd.exe") : "npm";
  const argv = windows ? ["/d", "/s", "/c", "npm", ...args] : args;
  return spawnSync(command, argv, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, windowsHide: true });
}

function probe(): string | null {
  const dir = makeDir("lg-npm-version-");
  try {
    const r = plainNpm(["--version"], dir.root);
    return !r.error && r.status === 0 ? r.stdout.trim() : null;
  } finally {
    dir.cleanup();
  }
}

/** The version of that npm, or null when there is none, so real-npm tests can skip with a clear reason. */
export const NPM_VERSION = probe();
export const NPM_OK = NPM_VERSION !== null;

/** The files in a tarball, sorted. */
export function packedFiles(tarball: string): string[] {
  const dir = makeDir("lg-unpack-");
  try {
    return extractTarball(readFileSync(tarball), join(dir.root)).files.sort();
  } finally {
    dir.cleanup();
  }
}
