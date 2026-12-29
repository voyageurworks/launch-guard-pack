import { randomBytes } from "node:crypto";
import { downgrade, isAllowed } from "../allow.js";
import { git as runGit, gitBytes } from "../git.js";
import { GIT_HEAVY_TIMEOUT_MS, isTimeout } from "../gitTimeouts.js";
import { cleanText, displayPath } from "../denylist.js";
import type { DenyEntry } from "../denylist.js";
import type { Finding, Label } from "../types.js";
import { classifyNotebookLine, StatementTracker } from "./secrets.js";
import { matchingEntries } from "./terms.js";

/** Commits read per `git log` call, so no single call returns an unbounded amount of text. */
const BATCH = 100;
const MAX_BUFFER = 256 * 1024 * 1024;
/** Files not shown as plain text that are looked at; beyond this the history counts as not fully read. */
const MAX_BINARY_CHECKS = 500;
const BINARY_BATCH = 50;
/** Parents git can compare a merge with in one diff on every system. */
const MAX_PARENTS = 16;

const SEP = "\u0000";
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const SHORT_SHA = /^[0-9a-f]{4,64}$/;

export interface HistoryOptions {
  /** Largest output (bytes) accepted from one git call. Default 256 MB; lower it to test the overflow path. */
  maxBuffer?: number;
  /** Commits per `git log` call. Default 100. */
  batch?: number;
}

/** None of the history could be read, so there is nothing to report on. Carries no detail, because that could hold private text. */
export class UnreadHistory extends Error {}

const git = (root: string, args: string[], maxBuffer: number, timeout?: number): string => runGit(root, args, { maxBuffer, timeout });

/** A repo-level finding with no path: the file column holds a fixed word. */
function note(severity: "info", label: Label): Finding {
  return { category: "history", severity, file: "history", line: null, label, entry: null };
}

function hit(file: string, label: Label, entry: number | null, line: number | null, path?: string): Finding {
  return {
    category: "history",
    severity: path === undefined ? "block" : downgrade(path, "block"),
    file,
    line,
    label,
    entry,
  };
}

/** Path from the `+++ ` header of a diff (prefixes are pinned to a/ and b/); null for a deletion. */
function newPath(header: string): string | null {
  let p = header.replace(/\t.*$/, "");
  if (p === "/dev/null") return null;
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  return p.startsWith("b/") ? p.slice(2) : p;
}

/** Findings for the text of one commit message (lines against secret rules, the whole text against the list). */
function scanText(text: string, where: string, entries: DenyEntry[], out: Finding[]): void {
  const tracker = new StatementTracker();
  if (text.split(/\r?\n/).map((l) => tracker.classify(l)).some((label) => label !== null)) {
    out.push(hit(where, "secret in history", null, null));
  }
  for (const e of matchingEntries(text, entries)) out.push(hit(where, "term in history", e.entry, null));
}

/** One changed file of a commit; a merge has one colon, mode, id and letter for each parent. */
const RAW_LINE = /^:+\d{6}(?: \d{6})+(?: [0-9a-f]+\.*)+ ([0-9a-f]+)\.* ([A-Z]+)\d*\t(.*)$/;

/** Findings for the lines of one text: secrets, notebook strings and list entries, with a line number each. */
class LineScanner {
  private tracker = new StatementTracker();
  private previous = "";
  constructor(
    private readonly where: string,
    private readonly path: string | undefined,
    private readonly entries: DenyEntry[],
    private readonly out: Finding[],
  ) {}

  /** An added line. Every one goes in, so a statement is followed across it. */
  add(text: string, line: number): void {
    const label = this.tracker.classify(text) ?? (this.path === undefined ? null : classifyNotebookLine(this.path, text));
    if (!isAllowed(text, this.previous)) {
      if (label !== null) this.out.push(hit(this.where, "secret in history", null, line, this.path));
      for (const e of matchingEntries(text, this.entries)) this.out.push(hit(this.where, "term in history", e.entry, line));
    }
    this.previous = text;
  }

  /** An unchanged line: it keeps a statement whole, its own findings belong to older commits. */
  context(text: string): void {
    this.tracker.classify(text);
    this.previous = text;
  }

  removed(text: string): void {
    this.previous = text;
  }
}

/** A stored file whose lines the patch did not show as text, and where it appears. */
interface StoredFile {
  where: string;
  path?: string;
  /** "hidden": git showed only that it differs. "shown": its lines were in the patch, but hold NUL bytes. "ref": only a ref points at it. */
  kind: "hidden" | "shown" | "ref";
}
type StoredFiles = Map<string, StoredFile[]>;

function remember(files: StoredFiles, blob: string, file: StoredFile): void {
  const known = files.get(blob);
  if (known) known.push(file);
  else files.set(blob, [file]);
}

/**
 * The text of a file that holds NUL bytes: UTF-16 with a byte order mark, or bytes that read as text once the NULs are gone (UTF-16
 * without a mark, or added to a file that was not UTF-16, as `>>` in PowerShell 5.1 does). A file with a mark is read both ways, because
 * another program may have added plain text to it. Empty for a real binary, "unreadable" for UTF-32.
 */
function wideTexts(bytes: Buffer): string[] | "unreadable" {
  const mark = bytes.subarray(0, 4).toString("hex");
  if (mark === "fffe0000" || mark === "0000feff") return "unreadable";
  const bare = (): string => bytes.toString("utf8").replaceAll("\0", "");
  if (mark.startsWith("fffe")) return [bytes.toString("utf16le", 2), bare()];
  if (mark.startsWith("feff")) return [Buffer.from(bytes.subarray(2, bytes.length & ~1)).swap16().toString("utf16le"), bare()];
  let control = 0;
  let nul = 0;
  for (const b of bytes) {
    if (b === 0) nul++;
    else if ((b < 32 && (b < 8 || b > 13) && b !== 27) || b === 127) control++;
  }
  if (nul === 0 || control > (bytes.length - nul) / 100) return [];
  return [bare()];
}

/**
 * Reads the stored files the patches did not show as text and scans those that are text after all, UTF-16 above all. True when every one was
 * dealt with. git calls a changed file binary when it holds a NUL byte or when an attribute (`-diff`, `binary`) says so; one without a NUL
 * byte is text of which no line was read, so the answer is false. So it is when there are too many to look at, or one cannot be read.
 */
function scanStored(root: string, files: StoredFiles, entries: DenyEntry[], out: Finding[], maxBuffer: number): boolean {
  let complete = files.size <= MAX_BINARY_CHECKS;
  const blobs = [...files].slice(0, MAX_BINARY_CHECKS);
  // Many files per git process: one process each costs seconds on Windows.
  for (let at = 0; at < blobs.length; at += BINARY_BATCH) {
    const batch = blobs.slice(at, at + BINARY_BATCH);
    let answer: Buffer;
    try {
      answer = gitBytes(root, ["cat-file", "--batch"], { input: `${batch.map(([id]) => id).join("\n")}\n`, maxBuffer, timeout: GIT_HEAVY_TIMEOUT_MS });
    } catch (err) {
      complete = false;
      if (isTimeout(err)) break;
      continue;
    }
    // Each answer is "<id> blob <size>", a line break, the bytes, and one more line break.
    let pos = 0;
    for (const [, places] of batch) {
      const end = answer.indexOf(10, pos);
      const head = end < 0 ? null : /^[0-9a-f]+ blob (\d+)$/.exec(answer.toString("latin1", pos, end));
      if (!head) {
        complete = false;
        break;
      }
      const size = Number(head[1]);
      const bytes = answer.subarray(end + 1, end + 1 + size);
      pos = end + 1 + size + 1;
      const nul = bytes.includes(0);
      if (size > 0 && !bytes.subarray(0, 8000).includes(0) && places.some((p) => p.kind === "hidden")) complete = false;
      const texts = nul ? wideTexts(bytes) : places.some((p) => p.kind === "ref") ? [bytes.toString("utf8")] : [];
      if (texts === "unreadable") {
        complete = false;
        continue;
      }
      for (const text of texts) {
        const lines = text.split(/\r?\n/);
        for (const { where, path } of places) {
          const scanner = new LineScanner(where, path, entries, out);
          lines.forEach((line, i) => scanner.add(line, i + 1));
        }
      }
    }
  }
  return complete;
}

/**
 * Scans one commit's raw name list and patch: every touched path against the list, added lines for secrets and terms. In a merge
 * (one column for each parent) a line counts as added when no parent has it. Files whose lines are not shown as plain text go into
 * `stored`. False when git showed a file as binary that could not be told from the name list.
 */
function scanPatch(sha: string, patch: string[], entries: DenyEntry[], out: Finding[], stored: StoredFiles): boolean {
  const blobs = new Map<string, string>();
  const deleted = new Set<string>();
  let complete = true;
  let path: string | null = null;
  /** The path of a merge's file, which git does not repeat when the file is binary. */
  let merged: string | null = null;
  let oldLeft: number[] = [];
  let newLeft = 0;
  let lineNo = 0;
  let scanner: LineScanner | null = null;
  const place = (p: string): string => `${sha}:${displayPath(p, entries)}`;
  const store = (p: string, kind: "hidden" | "shown"): void => {
    const blob = blobs.get(p);
    if (blob) remember(stored, blob, { where: place(p), path: p, kind });
    else complete = false;
  };
  for (const raw of patch) {
    if (newLeft > 0 || oldLeft.some((n) => n > 0)) {
      if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
      const columns = raw.slice(0, oldLeft.length);
      const text = raw.slice(oldLeft.length);
      const gone = columns.includes("-");
      oldLeft = oldLeft.map((n, i) => (columns[i] === (gone ? "-" : " ") ? n - 1 : n));
      if (gone) {
        scanner?.removed(text);
        continue;
      }
      newLeft--;
      const n = lineNo++;
      if (columns.includes(" ")) scanner?.context(text);
      else {
        scanner?.add(text, n);
        if (path !== null && text.includes("\0")) store(path, "shown");
      }
      continue;
    }
    const rawLine = RAW_LINE.exec(raw);
    if (rawLine) {
      // Name-only information: present for renames, empty files, mode changes and binaries, which have no +++ line.
      let p = rawLine[3].split("\t").pop() ?? "";
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      if (rawLine[2].includes("D")) deleted.add(p);
      else {
        blobs.set(p, rawLine[1]);
        for (const e of matchingEntries(cleanText(p), entries)) {
          out.push(hit(place(p), "path matches list", e.entry, null));
        }
      }
    } else if (raw.startsWith("diff --")) {
      path = null;
      merged = /^diff --(?:combined|cc) (.*)$/.exec(raw)?.[1] ?? null;
      if (merged?.startsWith('"') && merged.endsWith('"')) merged = merged.slice(1, -1);
    } else if (raw === "Binary files differ") {
      if (merged === null) complete = false;
      else if (!deleted.has(merged)) store(merged, "hidden");
    } else if (raw.startsWith("Binary files ")) {
      const shown = /^Binary files .* and ("?)b\/(.*)\1 differ$/.exec(raw);
      if (shown) store(shown[2], "hidden");
      else if (!raw.endsWith(" and /dev/null differ")) complete = false;
    } else if (raw.startsWith("+++ ")) {
      path = newPath(raw.slice(4));
    } else {
      const m = /^(@@+)((?: -\d+(?:,\d+)?)+) \+(\d+)(?:,(\d+))? \1/.exec(raw);
      if (m) {
        oldLeft = m[2].trim().split(" ").map((range) => Number(range.split(",")[1] ?? 1));
        newLeft = m[4] === undefined ? 1 : Number(m[4]);
        lineNo = Number(m[3]);
        scanner = path === null ? null : new LineScanner(place(path), path, entries, out);
      }
    }
  }
  return complete;
}

const TRAILER = /^\s*(?:co-authored-by|signed-off-by)\s*:/i;

/** Every address in a co-author or sign-off line. Reads the line once, however long it is. */
function trailerAddresses(line: string): string[] {
  const start = TRAILER.exec(line);
  if (!start) return [];
  return line
    .slice(start[0].length)
    .split(/[<>(),;:"\s]+/)
    .map((word) => (word.endsWith(".") ? word.slice(0, -1) : word))
    .filter((word) => word.includes("@", 1) && !word.endsWith("@"));
}

/** Shared addresses that services sign commits with: Dependabot's sign-off and Cursor's agent. They name no person. */
const SERVICE_ADDRESSES = new Set(["support@github.com", "cursoragent@cursor.com"]);

/** An address that identifies nobody: a no-reply address, a service's own address, a reserved example domain (RFC 2606), or no address at all. */
function neutralEmail(email: string): boolean {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at < 1 || SERVICE_ADDRESSES.has(address)) return true;
  const domain = address.slice(at + 1);
  if (domain === "users.noreply.github.com" || /^(noreply|no-reply|donotreply)$/.test(address.slice(0, at))) return true;
  return /(^|\.)(example\.(com|net|org)|example|invalid|test|localhost)$/.test(domain);
}

/**
 * How many real email addresses the published commits carry, as author or committer or in a closing line such as Co-authored-by
 * (GitHub adds those to a squash merge by itself). The addresses of people who made a tag, and those elsewhere in a message, are not counted. Needs no private list, so it also works in CI. Only commits on a branch,
 * tag or remote branch count (the reflog is local). The finding holds two numbers, never an address or a name. When git fails or times
 * out the answer is "history incomplete", never silence.
 */
export function authorEmails(root: string, maxBuffer = MAX_BUFFER): Finding | null {
  let text: string;
  try {
    text = git(root, ["log", "--branches", "--tags", "--remotes", "-z", "--format=%ae%n%ce%n%B"], maxBuffer);
  } catch {
    return note("info", "history incomplete");
  }
  const addresses = new Set<string>();
  let commits = 0;
  for (const record of text.split("\0")) {
    const [author = "", committer = "", ...message] = record.split(/\r?\n/);
    // Read line by line: git's own trailer list misses a Co-authored-by that is followed by more text, as in a squash message.
    const named = message.flatMap(trailerAddresses);
    const real = [author, committer, ...named].filter((email) => !neutralEmail(email));
    if (real.length > 0) commits++;
    for (const email of real) addresses.add(email.trim().toLowerCase());
  }
  if (commits === 0) return null;
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return { ...note("info", "author email in commits"), file: `${count(addresses.size, "address", "addresses")} in ${count(commits, "commit", "commits")}` };
}

/**
 * Scans every commit reachable from any ref or the reflog: touched paths, added lines of each patch, commit
 * messages, author and committer names and emails, ref names and reflog subjects. A finding holds the short commit
 * id and path (or the words message/author, `ref #n`, `reflog #n`), never author, email, message, ref name or
 * matched text. Git is run with argument arrays only (no shell); errors become a fixed info finding, never the
 * error text, and `UnreadHistory` is thrown when not one commit could be read. Record markers carry a per-run
 * random nonce so file text cannot forge them.
 */
export function scanHistory(root: string, entries: DenyEntry[], options: HistoryOptions = {}): Finding[] {
  const maxBuffer = options.maxBuffer ?? MAX_BUFFER;
  const batchSize = Math.max(1, options.batch ?? BATCH);
  let shallow: boolean;
  let shas: string[];
  try {
    shallow = git(root, ["rev-parse", "--is-shallow-repository"], maxBuffer).trim() === "true";
    shas = git(root, ["rev-list", "--all", "--reflog"], maxBuffer).split(/\r?\n/).filter((s) => s !== "");
  } catch {
    throw new UnreadHistory();
  }
  if (shas.some((s) => !FULL_SHA.test(s))) throw new UnreadHistory();
  if (shas.length === 0) return [note("info", "no commits")];

  const out: Finding[] = [];
  const stored: StoredFiles = new Map();
  let incomplete = shallow;

  try {
    const format = "--format=%(refname) %(objectname) %(objecttype) %(object) %(type)";
    const refs = git(root, ["for-each-ref", format], maxBuffer).split(/\r?\n/).filter((r) => r !== "");
    refs.forEach((line, i) => {
      const [ref, id, type, taggedId, taggedType] = line.split(" ");
      const where = `ref #${i + 1}`;
      for (const e of matchingEntries(ref, entries)) out.push(hit(where, "term in history", e.entry, null));
      // The commit scan reads what is in commits; a ref can also point straight at a file, a folder or a tag of a tag.
      const [target, kind] = type === "tag" ? [taggedId, taggedType] : [id, type];
      if (kind === "blob") remember(stored, target, { where, kind: "ref" });
      else if (kind !== "commit") incomplete = true;
    });
  } catch {
    incomplete = true;
  }

  try {
    const subjects = git(root, ["reflog", "show", "--all", "--format=%gs"], maxBuffer).split(/\r?\n/).filter((s) => s !== "");
    subjects.forEach((subject, i) => {
      for (const e of matchingEntries(subject, entries)) out.push(hit(`reflog #${i + 1}`, "term in history", e.entry, null));
    });
  } catch {
    incomplete = true;
  }

  const nonce = randomBytes(16).toString("hex");
  const START = `@@START-${nonce}@@`;
  const END = `@@END-${nonce}@@`;

  // A plain patch of a merge commit is empty, so a secret added only while resolving a conflict would be missed. `-c` compares a merge
  // with all its parents at once and shows the lines that none of them has. (`--remerge-diff` would repeat the merge: it can run a merge
  // program that the repository names, writes objects into the repository, and shows nothing for three or more parents.)
  const args = (list: string[]): string[] => [
    // Pinned so the user's own git config cannot change what is parsed (no root-commit diff, blank-line trimming, fewer context lines).
    "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.suppressBlankEmpty=false",
    "log", "--no-walk", "--root", "-U3", "-p", "--raw", "--no-color", "--no-ext-diff", "--no-textconv", "-c",
    "--src-prefix=a/", "--dst-prefix=b/",
    `--format=${START}%h%x00%an%x00%ae%x00%cn%x00%ce%x00%p%x00%B${END}`,
    ...list,
  ];

  // Annotated tags carry their own message and tagger, which no commit scan reads.
  try {
    const tags = git(
      root,
      ["for-each-ref", "refs/tags", `--format=${START}%(objecttype)%00%(taggername)%00%(taggeremail)%00%(contents)${END}`],
      maxBuffer,
    );
    tags.split(START).slice(1).forEach((record, i) => {
      const endAt = record.indexOf(END);
      if (endAt < 0) {
        incomplete = true;
        return;
      }
      const [kind, name, email, ...rest] = record.slice(0, endAt).split(SEP);
      if (kind !== "tag") return;
      const where = `tag #${i + 1}`;
      const tagger = new Set<number>();
      for (const field of [name ?? "", email ?? ""]) for (const e of matchingEntries(field, entries)) tagger.add(e.entry);
      for (const entry of [...tagger].sort((a, b) => a - b)) out.push(hit(where, "term in history", entry, null));
      scanText(rest.join(SEP), where, entries, out);
    });
  } catch {
    incomplete = true;
  }

  let timedOut = false;
  let commitsRead = 0;
  /** Reads and scans these commits; returns the number of commits that could not be used (0 when all were). */
  const scanBatch = (list: string[]): number => {
    let text: string;
    try {
      text = git(root, args(list), maxBuffer, GIT_HEAVY_TIMEOUT_MS);
    } catch (err) {
      if (isTimeout(err)) timedOut = true;
      return -1;
    }
    let bad = 0;
    let seen = 0;
    for (const record of text.split(START).slice(1)) {
      seen++;
      const endAt = record.indexOf(END);
      const header = endAt < 0 ? [] : record.slice(0, endAt).split(SEP);
      if (endAt < 0 || header.length < 7 || !SHORT_SHA.test(header[0])) {
        bad++;
        continue;
      }
      const [sha, an, ae, cn, ce, parents, ...rest] = header;
      if (parents.split(" ").length > MAX_PARENTS) incomplete = true;
      const authorEntries = new Set<number>();
      for (const field of [an, ae, cn, ce]) for (const e of matchingEntries(field, entries)) authorEntries.add(e.entry);
      for (const entry of [...authorEntries].sort((a, b) => a - b)) out.push(hit(`${sha}:author`, "term in history", entry, null));
      scanText(rest.join(SEP), `${sha}:message`, entries, out);
      if (!scanPatch(sha, record.slice(endAt + END.length).split(/\r?\n/), entries, out, stored)) incomplete = true;
    }
    commitsRead += seen - bad;
    return bad + Math.max(0, list.length - seen);
  };

  for (let at = 0; at < shas.length; at += batchSize) {
    const slice = shas.slice(at, at + batchSize);
    const result = scanBatch(slice);
    if (result === 0) continue;
    if (timedOut) {
      // git is not answering: retrying commit by commit would only multiply the wait.
      incomplete = true;
      break;
    }
    if (slice.length === 1) {
      incomplete = true;
      continue;
    }
    // The batch failed or was malformed: its findings so far may be partial, so redo it one commit at a time.
    // (A malformed batch is rare; duplicates are removed below.)
    for (const sha of slice) {
      if (scanBatch([sha]) !== 0) incomplete = true;
      if (timedOut) break;
    }
    if (timedOut) break;
  }

  if (commitsRead === 0) throw new UnreadHistory();
  // git that does not answer is not asked again.
  if (!timedOut && !scanStored(root, stored, entries, out, maxBuffer)) incomplete = true;

  const seenKeys = new Set<string>();
  const unique = out.filter((f) => {
    const key = `${f.file}|${f.line}|${f.label}|${f.entry}`;
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  const emails = authorEmails(root, maxBuffer);
  if (emails?.label === "history incomplete") incomplete = true;
  else if (emails) unique.push(emails);
  if (incomplete) unique.unshift(note("info", "history incomplete"));
  return unique;
}
