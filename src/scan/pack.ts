import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isEnvFile } from "../files.js";
import type { RepoFile } from "../files.js";
import type { Finding, Label, Severity } from "../types.js";
import { isAiFile } from "./basics.js";

const AGENT_DIRS = new Set([".claude", ".codex", ".cursor", ".gemini", ".windsurf"]);
const SSH_KEY = /^id_(?:rsa|dsa|ecdsa|ed25519)$/;
const MAX_MAP_BYTES = 64 * 1024 * 1024;
const MAX_KEY_BYTES = 1024 * 1024;

function make(severity: Severity, file: string, label: Label): Finding {
  return { category: "package", severity, file, line: null, label, entry: null };
}

/** True for a session or transcript file, decided from the name alone. */
function isSessionFile(name: string): boolean {
  return /(?:session|transcript)/.test(name) && /\.(?:md|json|jsonl)$/.test(name);
}

/** True when the file text holds a private-key header. Returns a flag only, never any text. */
function holdsPrivateKey(full: string): boolean {
  try {
    if (statSync(full).size > MAX_KEY_BYTES) return false;
    return readFileSync(full, "utf8").includes("PRIVATE KEY");
  } catch {
    return false;
  }
}

/** True when a source map embeds source text; null when it is not valid JSON or cannot be read. */
function mapEmbedsSources(full: string): boolean | null {
  try {
    if (statSync(full).size > MAX_MAP_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const content = (parsed as { sourcesContent?: unknown }).sourcesContent;
    return Array.isArray(content) && content.some((c) => typeof c === "string" && c !== "");
  } catch {
    return null;
  }
}

/**
 * Rules for what a package must not ship, decided from file names and (for source maps and PEM files) a yes/no
 * look inside. Findings carry the path inside the package, fixed text and never any file content.
 */
export function scanPackageFiles(root: string, files: RepoFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const f of files) {
    const path = f.path;
    const parts = path.toLowerCase().split("/");
    const name = parts[parts.length - 1]!;
    const dirs = parts.slice(0, -1);
    const bundled = dirs.includes("node_modules");
    const full = join(root, path);

    if (dirs.some((d) => AGENT_DIRS.has(d)) || name === "settings.local.json") {
      findings.push(make("block", path, "agent folder in package"));
    } else if (!bundled && isSessionFile(name)) {
      findings.push(make("block", path, "agent file in package"));
    } else if (!bundled && isAiFile(path)) {
      findings.push(make("warn", path, "agent file in package"));
    }
    if (isEnvFile(path)) findings.push(make("block", path, "env file in package"));
    if (name === ".npmrc") findings.push(make("block", path, ".npmrc in package"));
    if (dirs.includes(".git") || name === ".git") findings.push(make("block", path, "git data in package"));

    if (SSH_KEY.test(name) || name.endsWith(".p12") || name.endsWith(".pfx")) {
      findings.push(make("block", path, "private key file in package"));
    } else if (name.endsWith(".pem") || name.endsWith(".key")) {
      findings.push(
        holdsPrivateKey(full) ? make("block", path, "private key file in package") : make("warn", path, "key or certificate file in package"),
      );
    }

    if (name.endsWith(".map")) {
      const embeds = mapEmbedsSources(full);
      if (embeds === null) findings.push(make("warn", path, "source map in package"));
      else if (embeds) findings.push(make("warn", path, "source map with sources"));
    }
  }
  return findings;
}

type Manifest = { files?: unknown; scripts?: unknown; bin?: unknown; main?: unknown; exports?: unknown; types?: unknown; typings?: unknown; style?: unknown; sass?: unknown };

/** True when `target` names a file inside the unpacked package. A path that leaves the package is never looked at. */
function shipsFile(root: string, target: string): boolean {
  const full = resolve(root, target);
  const inside = relative(root, full);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false;
  try {
    return statSync(full).isFile();
  } catch {
    return false;
  }
}

const SCRIPT = /\.(?:[cm]?[jt]sx?|node|wasm|vue|svelte|coffee)$/i;
const ASSET = /\.(?:css|scss|sass|less|styl|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico|json|mdx?|markdown)$/i;
/** Texts that nearly every package ships, so they say nothing about how it is used. */
const USUAL_TEXT = /^(?:readme|changelog|changes|history|licen[cs]e|copying|notice|security|contributing|code_of_conduct|authors)\b[^/]*$/i;

/**
 * True for a package that is used by the path of a file, such as stylesheets, fonts, texts or shared settings, with a `main` left over from
 * `npm init`: it names its stylesheet, or `main` is in the top folder (a build writes into a folder), the `files` list does not ask for it,
 * and files of that kind ship without any script.
 */
function worksWithoutMain(root: string, manifest: Manifest, main: string): boolean {
  if ([manifest.style, manifest.sass].some((s) => typeof s === "string" && shipsFile(root, s))) return true;
  const name = posix.normalize(main.replace(/\\/g, "/"));
  if (name.includes("/")) return false;
  if (Array.isArray(manifest.files) && manifest.files.some((f) => typeof f === "string" && posix.join("/", f) === `/${name}`)) return false;
  const shipped = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((p) => p.replace(/\\/g, "/"))
    .filter((p) => p !== "package.json" && !USUAL_TEXT.test(p) && !p.split("/").includes("node_modules"));
  return shipped.some((p) => ASSET.test(p)) && !shipped.some((p) => SCRIPT.test(p));
}

/**
 * True when `bin` or `main` names a file that would not ship, usually because the build did not run first. `main` follows Node's
 * own lookup (the usual endings, a folder's index, then the package's index.js). A missing `main` counts only when nothing else can
 * be used: `npm init` writes one that programs, type packages, stylesheet packages and packages with `exports` often leave behind.
 */
function programFileMissing(root: string, manifest: Manifest): boolean {
  const { bin, main } = manifest;
  const bins = (typeof bin === "object" && bin !== null ? Object.values(bin) : [bin]).filter((b) => typeof b === "string" && b !== "") as string[];
  // npm reads a bin path as starting at the package folder, also when it is written with a leading slash.
  if (bins.some((b) => !shipsFile(root, posix.join("/", b.replace(/\\/g, "/")).slice(1)))) return true;
  if (typeof main !== "string" || main === "" || bins.length > 0 || manifest.exports || manifest.types || manifest.typings) return false;
  const endings = ["", ".js", ".json", ".node", "/index.js", "/index.json", "/index.node"];
  return !endings.some((e) => shipsFile(root, main + e)) && !shipsFile(root, "index.js") && !worksWithoutMain(root, manifest, main);
}

/**
 * Reads the packed package.json for three yes/no facts: whether a `files` list limits what ships (an `.npmignore` in
 * the source folder counts too), whether an install-time script will run on the consumer's machine, and whether the files that
 * `bin` and `main` name are in the package. The finding never repeats a path from the file.
 */
export function scanPackageManifest(root: string, sourceRoot: string): Finding[] {
  let manifest: Manifest;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    manifest = parsed as typeof manifest;
  } catch {
    return [];
  }
  const findings: Finding[] = [];
  if (!Array.isArray(manifest.files) && !existsSync(join(sourceRoot, ".npmignore"))) {
    findings.push(make("warn", "package.json", "no files list in package"));
  }
  if (programFileMissing(root, manifest)) findings.push(make("warn", "package.json", "program file missing from package"));
  const scripts = manifest.scripts;
  if (typeof scripts === "object" && scripts !== null) {
    const s = scripts as Record<string, unknown>;
    if (["install", "preinstall", "postinstall"].some((k) => typeof s[k] === "string")) {
      findings.push(make("warn", "package.json", "install script in package"));
    }
  }
  return findings;
}
