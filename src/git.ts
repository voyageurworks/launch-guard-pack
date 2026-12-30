import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import { GIT_QUICK_TIMEOUT_MS } from "./gitTimeouts.js";

/**
 * The one place that decides how other programs are started. The scanned folder may be someone else's clone, so neither a file
 * in it nor a line in its `.git/config` may choose a program that runs.
 */

const WINDOWS = process.platform === "win32";

/**
 * Windows looks for a program in the current folder before the PATH, so a `git.exe` or `npm.cmd` in the scanned folder would run.
 * This switch turns that off, for programs started from here and for cmd.exe. Every entry point calls it before anything starts.
 */
export function hardenProcess(): void {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

const real = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};

function isInside(folder: string, parent: string): boolean {
  const way = relative(parent, folder); // ignores letter case on Windows
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/**
 * `value` (a PATH) without the entries a repository could fill: empty and relative ones, which mean the current folder, every
 * `node_modules/.bin` (npx puts the one of the current folder first), and any folder inside `root`. A person whose whole home folder is a
 * repository keeps the programs in it.
 */
export function trustedPath(value: string, root: string, home: string = homedir()): string {
  const entries = WINDOWS ? (value.match(/(?:"[^"]*(?:"|$)|[^;])+/g) ?? []) : value.split(delimiter);
  const roots = isInside(home, root) || isInside(real(home), real(root)) ? [] : [resolve(root), real(root)];
  const kept = entries.filter((entry) => {
    // `\\?\C:\x` and `\\.\C:\x` are other ways to write C:\x.
    const folder = WINDOWS ? entry.replace(/"/g, "").replace(/^[\\/]{2}[?.][\\/](?:UNC(?=[\\/])|(?=[a-z]:))/i, (p) => (/UNC$/i.test(p) ? "\\" : "")) : entry;
    if (WINDOWS ? !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(folder) : !isAbsolute(folder)) return false;
    if (/[\\/]node_modules[\\/]+\.bin[\\/]*$/i.test(folder)) return false;
    return !roots.some((r) => isInside(resolve(folder), r) || isInside(real(folder), r));
  });
  // An empty PATH means the current folder on Linux and macOS. Nothing can be found in /dev/null, so a missing git is reported as missing.
  return kept.length === 0 && !WINDOWS ? "/dev/null" : kept.join(delimiter);
}

/** The environment for any program started while `root` is examined. A value of undefined removes the variable. */
export function safeEnv(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  hardenProcess();
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (WINDOWS ? key.toLowerCase() === "path" : key === "PATH") env[key] = trustedPath(env[key] ?? "", root);
  }
  return { ...env, ...extra };
}

/** Settings a repository's own config must not decide, because they name a program or change the text that is parsed. */
const SAFE_OPTIONS = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.askPass=",
  "-c", "credential.helper=",
  "-c", "http.saveCookies=false",
  "-c", "log.showSignature=false",
  "-c", "diff.submodule=short",
  "-c", "protocol.ext.allow=never",
  "-c", "core.quotePath=false",
  "-c", "i18n.logOutputEncoding=UTF-8",
];

const SAFE_ENV: Record<string, string> = {
  // A partial clone fetches missing objects by itself, with programs its config names. Git before 2.45 does not know the first
  // setting; the second one refuses every way of fetching, so those versions fail as well instead of connecting.
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  // Replacement objects and grafts show another history than the one that is stored and published.
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  // Messages in English, so "dubious ownership" is recognised.
  LC_ALL: "C",
};

export interface GitOptions {
  maxBuffer?: number;
  timeout?: number;
  /** Where git starts, when that is not the scanned folder. */
  cwd?: string;
  /** Added to the environment, for the one call that may use the network. */
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** Keep what git says on its error stream, on the error that is thrown. It is never printed. */
  keepErrors?: boolean;
}

const userFiles = new Map<string, string[]>();

/**
 * Options that give git the user's own global ignore and attribute files, in place of any that the repository's config names: a file it
 * names elsewhere could keep other files out of the scan. A setting on the command line wins over every config file.
 */
function userFileOptions(root: string): string[] {
  const known = userFiles.get(root);
  if (known !== undefined) return known;
  // Where git looks when nothing is set.
  const base = process.env.XDG_CONFIG_HOME || (WINDOWS || process.env.HOME ? "~/.config" : "");
  const files = new Map([["core.excludesfile", base && `${base}/git/ignore`], ["core.attributesfile", base && `${base}/git/attributes`]]);
  let options: string[] = [];
  const asOptions = () => [...files].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  try {
    const out = runGit(root, ["config", "--includes", "--show-scope", "-z", "--get-regexp", "^core\\.(excludes|attributes)file$"], [], {}).toString("utf8");
    const fields = out.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [key, value] = fields[i + 1]!.split("\n", 2);
      if (value !== undefined && ["system", "global", "command"].includes(fields[i]!)) files.set(key!, value);
    }
    options = asOptions();
  } catch (err) {
    // 1 means that nothing is set. Anything else, such as a git before 2.26, leaves git to itself.
    if ((err as { status?: unknown }).status === 1) options = asOptions();
  }
  userFiles.set(root, options);
  return options;
}

/** Runs git in `root` and answers with the bytes it printed. Arguments go in as a list, never through a shell. */
export function gitBytes(root: string, args: string[], options: GitOptions = {}): Buffer {
  return runGit(root, args, userFileOptions(root), options);
}

function runGit(root: string, args: string[], more: string[], options: GitOptions): Buffer {
  return execFileSync("git", [...SAFE_OPTIONS, ...more, ...args], {
    cwd: options.cwd ?? root,
    env: safeEnv(root, { ...SAFE_ENV, ...options.env }),
    maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
    timeout: options.timeout ?? GIT_QUICK_TIMEOUT_MS,
    ...(options.input === undefined ? {} : { input: options.input }),
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", options.keepErrors ? "pipe" : "ignore"],
  });
}

/** Like `gitBytes`, as text. */
export function git(root: string, args: string[], options: GitOptions = {}): string {
  return gitBytes(root, args, options).toString("utf8");
}
