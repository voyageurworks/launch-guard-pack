import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDenyList } from "../denylist.js";
import { makeDir, makeRepo } from "../testRepos.js";
import type { TestRepo } from "../testRepos.js";
import { authorEmails, scanHistory } from "./history.js";

// Places in the history where a secret used to be missed without a note.
const SLOW = 180_000;
// Built by concatenation so this file holds nothing key-shaped.
const FAKE_AWS = "AKI" + "A" + "ZQSENTINEL7731" + "XY";
const SECRET_LINE = `aws = ${FAKE_AWS}`;

const open: Array<{ cleanup(): void }> = [];
afterEach(() => {
  while (open.length) open.pop()!.cleanup();
});
function newRepo(): TestRepo {
  const repo = makeRepo();
  open.push(repo);
  return repo;
}
function put(repo: TestRepo, path: string, bytes: Buffer) {
  mkdirSync(dirname(join(repo.root, path)), { recursive: true });
  writeFileSync(join(repo.root, path), bytes);
}
const le = (text: string) => Buffer.from(text, "utf16le");
const be = (text: string) => le(text).swap16();
const LE_MARK = Buffer.from([0xff, 0xfe]);
const BE_MARK = Buffer.from([0xfe, 0xff]);
const secrets = (repo: TestRepo) =>
  scanHistory(repo.root, []).filter((f) => f.label === "secret in history").map((f) => `${f.file.replace(/^[0-9a-f]+:/, "")}:${f.line}`);
const labels = (repo: TestRepo) => scanHistory(repo.root, []).map((f) => f.label);

describe("UTF-16 text in old versions", () => {
  const text = `first\r\n${SECRET_LINE}\r\n`;
  it.each([
    ["little-endian, as PowerShell 5.1 writes it", Buffer.concat([LE_MARK, le(text)])],
    ["big-endian", Buffer.concat([BE_MARK, be(text)])],
    ["little-endian without a byte order mark", le(text)],
    ["big-endian without a byte order mark", be(text)],
    ["added by PowerShell 5.1 (>>) to a file that was not UTF-16", Buffer.concat([Buffer.from("first\n"), le(`${SECRET_LINE}\r\n`)])],
    ["UTF-16 first, with plain text added by another shell", Buffer.concat([LE_MARK, le("first\n"), Buffer.from(`${SECRET_LINE}\n`)])],
    ["far down in a file that git still shows as text", Buffer.concat([Buffer.from(`first ${"y".repeat(9000)}\n`), le(`${SECRET_LINE}\r\n`)])],
  ])("finds a secret in text that is %s", (_name, bytes) => {
    const repo = newRepo();
    put(repo, "env.txt", bytes);
    repo.commit("add");
    repo.git("rm", "-q", "env.txt");
    repo.commit("remove");
    expect(secrets(repo)).toEqual(["env.txt:2"]);
    expect(labels(repo)).not.toContain("history incomplete");
  }, SLOW);

  it("finds it when an attribute makes git show the file as text", () => {
    const repo = newRepo();
    put(repo, "env.txt", Buffer.concat([LE_MARK, le(text)]));
    repo.commit("add", { ".gitattributes": "*.txt diff\n" });
    expect(secrets(repo)).toEqual(["env.txt:2"]);
  }, SLOW);

  it("matches the private list, with letters outside ASCII, and prints none of it", () => {
    const repo = newRepo();
    const list = makeDir("lg-list-");
    open.push(list);
    list.write("list.txt", "personal|zq-é-name\n");
    put(repo, "zq.txt", Buffer.concat([LE_MARK, le("hello\nZQ-É-NAME\n")]));
    repo.commit("add");
    const found = scanHistory(repo.root, loadDenyList(join(list.root, "list.txt")).entries);
    expect(found.map((f) => [f.file.replace(/^[0-9a-f]+:/, ""), f.line, f.label, f.entry])).toEqual([["zq.txt", 2, "term in history", 1]]);
  }, SLOW);

  it("honours launch-guard-allow and the lower level for test files", () => {
    const repo = newRepo();
    put(repo, "a.txt", Buffer.concat([LE_MARK, le(`${SECRET_LINE} # launch-guard-allow: made up\n`)]));
    put(repo, "x.test.txt", Buffer.concat([LE_MARK, le(`${SECRET_LINE}\n`)]));
    repo.commit("add");
    expect(scanHistory(repo.root, []).map((f) => [f.severity, f.label])).toEqual([["warn", "secret in history"]]);
  }, SLOW);

  it("says the history is incomplete for UTF-32, which it cannot read", () => {
    const repo = newRepo();
    put(repo, "a.txt", Buffer.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]));
    repo.commit("add");
    expect(labels(repo)).toEqual(["history incomplete"]);
  }, SLOW);

  it("says so when git names a binary file in a way that cannot be matched to its contents", () => {
    const repo = newRepo();
    put(repo, "a and b/c.txt", Buffer.concat([LE_MARK, le(text)]));
    repo.commit("add");
    const found = labels(repo);
    expect(found.includes("history incomplete") || found.includes("secret in history")).toBe(true);
  }, SLOW);

  it("reads the UTF-16 files also when something else already made the history incomplete", () => {
    const repo = newRepo();
    put(repo, "env.txt", Buffer.concat([LE_MARK, le(text)]));
    repo.commit("add", { ".gitattributes": "*.cfg -diff\n", "a.cfg": "plain\n" });
    expect(labels(repo).sort()).toEqual(["history incomplete", "secret in history"]);
  }, SLOW);

  it("does not take a real binary for text", () => {
    const repo = newRepo();
    put(repo, "a.bin", Buffer.concat([Buffer.from([0x89, 0x50, 0, 1, 2, 3, 4, 5, 6, 7, 0]), Buffer.from(SECRET_LINE), Buffer.from([0, 1, 2, 3])]));
    repo.commit("add");
    expect(scanHistory(repo.root, [])).toEqual([]);
  }, SLOW);
});

describe("merges", () => {
  /** A merge of `parents` branches; `files` are changed while merging. */
  function octopus(parents: number, change: (repo: TestRepo) => void): TestRepo {
    const repo = newRepo();
    repo.commit("base", { "f.txt": "a\nb\nc\n" });
    const main = repo.git("symbolic-ref", "--short", "HEAD").trim();
    const heads = [repo.git("rev-parse", "HEAD").trim()];
    for (let i = 1; i < parents; i++) {
      repo.git("checkout", "-q", "-b", `side${i}`, main);
      repo.commit(`side ${i}`, { [`n${i}.txt`]: `${i}\n` });
      heads.push(repo.git("rev-parse", "HEAD").trim());
    }
    repo.git("checkout", "-q", main);
    change(repo);
    repo.git("add", "-A");
    const tree = repo.git("write-tree").trim();
    const merge = repo.git("commit-tree", tree, ...heads.flatMap((h) => ["-p", h]), "-m", "merge").trim();
    repo.git("reset", "-q", "--hard", merge);
    return repo;
  }

  it.each([2, 3, 4, 9])("finds secrets typed in while merging %i parents, in changed and in new files", (parents) => {
    const repo = octopus(parents, (r) => {
      r.write("f.txt", `a\n${SECRET_LINE}\nc`);
      r.write("new/file.txt", `one\ntwo\n${SECRET_LINE}`);
      put(r, "wide.txt", Buffer.concat([LE_MARK, le(`${SECRET_LINE}\n`)]));
    });
    expect(secrets(repo).sort()).toEqual(["f.txt:2", "new/file.txt:3", "wide.txt:1"]);
    expect(labels(repo)).not.toContain("history incomplete");
  }, SLOW);

  it("says the history is incomplete for a merge with more parents than git can compare", () => {
    const repo = octopus(20, (r) => r.write("f.txt", `a\n${SECRET_LINE}\nc`));
    expect(labels(repo)).toContain("history incomplete");
  }, SLOW);

  it("leaves nothing behind in the repository", () => {
    const repo = octopus(2, (r) => r.write("f.txt", "changed\n"));
    const count = () => repo.git("count-objects", "-v");
    const before = count();
    scanHistory(repo.root, []);
    expect(count()).toBe(before);
  }, SLOW);
});

describe("history that git shows differently from what is stored", () => {
  function secretThenClean(): { repo: TestRepo; secret: string } {
    const repo = newRepo();
    repo.commit("base", { "a.txt": "x\n" });
    repo.commit("add", { "k.txt": `${SECRET_LINE}\n` });
    const secret = repo.git("rev-parse", "HEAD").trim();
    repo.git("rm", "-q", "k.txt");
    repo.commit("remove");
    return { repo, secret };
  }

  it("a graft does not hide the commits before it", () => {
    const { repo } = secretThenClean();
    repo.git("reflog", "expire", "--expire=now", "--all");
    repo.write(".git/info/grafts", `${repo.git("rev-parse", "HEAD").trim()}\n`);
    expect(secrets(repo)).toEqual(["k.txt:1"]);
  }, SLOW);

  it("a replacement does not hide the commit it stands for", () => {
    const { repo, secret } = secretThenClean();
    const clean = repo.git("commit-tree", "HEAD^{tree}", "-p", `${secret}~1`, "-m", "clean").trim();
    repo.git("replace", secret, clean);
    expect(secrets(repo)).toEqual(["k.txt:1"]);
  }, SLOW);

  it("reads a file that only a ref points at, such as the replacement of a file", () => {
    const repo = newRepo();
    repo.commit("one", { "a.txt": "x\n" });
    repo.write("k.txt", `one\n${SECRET_LINE}\n`);
    const blob = repo.git("hash-object", "-w", "k.txt").trim();
    repo.git("replace", "-f", repo.git("rev-parse", "HEAD:a.txt").trim(), blob);
    const found = scanHistory(repo.root, []).filter((f) => f.label === "secret in history");
    expect(found.map((f) => [f.file, f.line])).toEqual([[expect.stringMatching(/^ref #\d+$/), 2]]);
  }, SLOW);

  it("says the history is incomplete when a ref points at a folder or at a tag of a tag", () => {
    const repo = newRepo();
    repo.commit("one", { "a.txt": "x\n" });
    repo.git("update-ref", "refs/zq/tree", repo.git("rev-parse", "HEAD^{tree}").trim());
    expect(labels(repo)).toEqual(["history incomplete"]);
    repo.git("update-ref", "-d", "refs/zq/tree");
    expect(labels(repo)).toEqual([]);
    repo.git("tag", "-a", "-m", "inner", "inner");
    repo.git("tag", "-a", "-m", "outer", "outer", "inner");
    repo.git("tag", "-d", "inner");
    expect(labels(repo)).toEqual(["history incomplete"]);
  }, SLOW);
});

describe("co-author lines", () => {
  const at = "@";
  const address = (name: string) => `${name}${at}mail.zq-sentinel.dev`;

  it.each([
    ["two in angle brackets", `Co-authored-by: A <${address("one")}>, B <${address("two")}>`],
    ["separated by a comma only", `Signed-off-by: ${address("one")},${address("two")}`],
    ["one as the name", `Co-authored-by: ${address("one")} <${address("two")}>`],
    ["the second one after a very long name", `Co-authored-by: A <${address("one")}> ${"x".repeat(5000)} <${address("two")}>`],
  ])("counts every address on one line: %s", (_name, line) => {
    const repo = newRepo();
    repo.commit(`merge\n\n${line}`, { "a.txt": "a" });
    expect(authorEmails(repo.root)?.file).toBe("2 addresses in 1 commit");
  }, SLOW);

  it("does not count one address twice because of the text around it", () => {
    const repo = newRepo();
    repo.commit(`merge\n\nCo-authored-by: ${address("one")} <${address("ONE")}>.\nSigned-off-by: (${address("one")}).`, { "a.txt": "a" });
    expect(authorEmails(repo.root)?.file).toBe("1 address in 1 commit");
  }, SLOW);

  // Each of these took between 7 seconds and minutes; the limit is wide so a slow machine does not fail it.
  it.each([
    ["lines without an address", () => `Co-authored-by: ${"x".repeat(980)}\n`.repeat(20_000)],
    ["short lines", () => `co-authored-by: a <${address("one")}>\n`.repeat(400_000)],
    ["one line of spaces", () => `co-authored-by${" ".repeat(20_000_000)}x`],
    ["one line of at signs", () => `co-authored-by: ${"a@".repeat(10_000_000)}`],
  ])("reads a 20 MB message in time that grows with its size: %s", (_name, message) => {
    const repo = newRepo();
    repo.write(".git/message", `t\n\n${message()}`);
    repo.git("commit", "-q", "--allow-empty", "--cleanup=verbatim", "-F", ".git/message");
    const start = Date.now();
    authorEmails(repo.root);
    expect(Date.now() - start).toBeLessThan(5000);
  }, SLOW);
});
