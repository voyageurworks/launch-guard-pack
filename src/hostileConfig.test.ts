import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { git } from "./git.js";
import { scanHistory } from "./scan/history.js";
import { checkReachability, remoteEnv } from "./scan/reachability.js";
import { makeDir, makeRepo, removeDir } from "./testRepos.js";
import type { TestRepo } from "./testRepos.js";

// The scanned repository's own .git/config can name programs. None of them may run, whichever git call would use it.
const SLOW = 180_000;
const slashes = (p: string) => p.split("\\").join("/");

/** Commands for git's shell that leave a file called `name`, and the names of those that ran. */
function traps() {
  const dir = makeDir("lg-trap-");
  return {
    command: (name: string, then = "") => `touch '${slashes(join(dir.root, name))}'${then === "" ? "" : `; ${then}`}`,
    ran: () => readdirSync(dir.root).sort(),
    cleanup: dir.cleanup,
  };
}

/** A repository with a merge that has a conflict, so an automatic merge would call a merge driver. */
function mergedRepo(): TestRepo {
  const repo = makeRepo();
  repo.commit("base", { "f.txt": "a\n", "g.txt": "a\n", ".gitattributes": "f.txt merge=trap diff=trap filter=trap\n" });
  repo.git("checkout", "-q", "-b", "side");
  repo.commit("side", { "f.txt": "side\n", "g.txt": "side\n" });
  repo.git("checkout", "-q", "-");
  repo.commit("main", { "f.txt": "main\n", "g.txt": "main\n" });
  try {
    repo.git("merge", "--no-commit", "side");
  } catch {
    // the conflict is the point
  }
  repo.commit("merge", { "f.txt": "both\n", "g.txt": "both\n" });
  return repo;
}

afterEach(() => vi.unstubAllEnvs());

describe("programs named in the scanned repository's config", () => {
  it("runs none of them in a full scan, online", async () => {
    const repo = mergedRepo();
    const trap = traps();
    const home = makeDir("lg-home-");
    vi.stubEnv("HOME", home.root);
    vi.stubEnv("USERPROFILE", home.root);
    try {
      repo.git("remote", "add", "origin", slashes(repo.root));
      repo.git("remote", "add", "proxied", "git://127.0.0.1:1/x");
      repo.git("remote", "add", "helper", "ext::" + trap.command("ext"));
      repo.git("remote", "add", "shell", "ssh://host.invalid/x");
      for (const [key, value] of [
        ["core.fsmonitor", trap.command("fsmonitor", "false")],
        ["core.sshCommand", trap.command("ssh", "false")],
        ["core.gitProxy", trap.command("gitproxy", "false")],
        ["core.askPass", trap.command("askpass", "false")],
        ["core.pager", trap.command("pager", "cat")],
        ["core.editor", trap.command("editor")],
        ["core.alternateRefsCommand", trap.command("alternates")],
        ["credential.helper", `!${trap.command("credential")}`],
        ["credential.https://host.invalid.helper", `!${trap.command("credential-url")}`],
        ["alias.log", `!${trap.command("alias")}`],
        ["diff.external", trap.command("external", "true")],
        ["diff.trap.command", trap.command("diffcommand", "true")],
        ["diff.trap.textconv", trap.command("textconv", "cat")],
        ["filter.trap.clean", trap.command("clean", "cat")],
        ["filter.trap.smudge", trap.command("smudge", "cat")],
        ["filter.trap.process", trap.command("process", "false")],
        ["merge.renormalize", "true"],
        ["merge.default", "trap"],
        ["merge.trap.driver", trap.command("merge", "true")],
        ["log.showSignature", "true"],
        ["gpg.program", trap.command("gpg", "false")],
        ["remote.origin.uploadpack", trap.command("uploadpack", "git-upload-pack")],
        ["protocol.ext.allow", "always"],
      ] as const) repo.git("config", key, value);
      const hooks = makeDir("lg-hooks-");
      for (const name of ["reference-transaction", "post-index-change", "pre-auto-gc"]) hooks.write(name, `#!/bin/sh\n${trap.command("hook")}\n`);
      repo.git("config", "core.hooksPath", slashes(hooks.root));
      expect(trap.ran().filter((n) => n !== "clean" && n !== "process" && n !== "fsmonitor" && n !== "hook")).toEqual([]);

      const before = trap.ran();
      const code = await main([repo.root], { out: () => undefined, err: () => undefined });
      expect(trap.ran()).toEqual(before);
      expect(code).toBe(0);
      hooks.cleanup();
    } finally {
      repo.cleanup();
      trap.cleanup();
      home.cleanup();
    }
  }, SLOW);

  it("asks no credential helper and no askpass program of the repository", () => {
    const repo = makeRepo();
    const trap = traps();
    try {
      repo.git("config", "credential.helper", `!${trap.command("helper")}`);
      repo.git("config", "credential.https://host.invalid.helper", `!${trap.command("url-helper")}`);
      repo.git("config", "core.askPass", trap.command("askpass"));
      expect(() => git(repo.root, ["credential", "fill"], { input: "protocol=https\nhost=host.invalid\n\n", env: remoteEnv("", "") })).toThrow();
      expect(trap.ran()).toEqual([]);
    } finally {
      repo.cleanup();
      trap.cleanup();
    }
  }, SLOW);

  it("does not let diff.submodule start a diff program from a submodule's config", () => {
    const repo = makeRepo();
    const trap = traps();
    try {
      const sub = join(repo.root, "sub");
      const inSub = (...args: string[]) => execFileSync("git", args, { cwd: sub, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      repo.write("sub/a.txt", "1\n");
      inSub("init", "-q");
      for (const text of ["1\n", "2\n"]) {
        repo.write("sub/a.txt", text);
        inSub("add", "-A");
        inSub("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x");
        repo.git("update-index", "--add", "--cacheinfo", `160000,${inSub("rev-parse", "HEAD")},sub`);
        repo.git("commit", "-q", "-m", "sub");
      }
      inSub("config", "diff.external", trap.command("submodule", "true"));
      repo.git("config", "diff.submodule", "diff");
      scanHistory(repo.root, []);
      expect(trap.ran()).toEqual([]);
    } finally {
      repo.cleanup();
      trap.cleanup();
    }
  }, SLOW);
});

describe("web settings in the scanned repository's config", () => {
  /** A web server in its own process. It serves one hidden pull-request ref, tries to set a cookie, and writes down what it was sent. */
  function server() {
    const dir = makeDir("lg-web-");
    dir.write(
      "server.mjs",
      `import http from "node:http"; import { appendFileSync, writeFileSync } from "node:fs";
      http.createServer((q, r) => {
        appendFileSync("log", q.url + " cookie=" + q.headers.cookie + " header=" + q.headers["x-zq"] + "\\n");
        r.setHeader("Set-Cookie", "a=b; Max-Age=9999"); r.setHeader("Content-Type", "text/plain");
        r.end("${"1".repeat(40)}\\trefs/heads/main\\n${"2".repeat(40)}\\trefs/pull/1/head\\n");
      }).listen(0, "127.0.0.1", function () { writeFileSync("port", String(this.address().port)); });
      setTimeout(() => process.exit(), 100000);`,
    );
    const child = spawn(process.execPath, ["server.mjs"], { cwd: dir.root, stdio: "ignore" });
    const port = join(dir.root, "port");
    for (let i = 0; i < 200 && !(existsSync(port) && readFileSync(port, "utf8") !== ""); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    const log = join(dir.root, "log");
    return {
      url: `http://127.0.0.1:${readFileSync(port, "utf8")}`,
      log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
      cleanup: () => (child.kill(), dir.cleanup()),
    };
  }
  const plainLsRemote = (repo: TestRepo, remote: string) => {
    try {
      repo.git("-c", "http.saveCookies=false", "ls-remote", remote);
    } catch {
      // only what it did matters
    }
  };

  it("cannot overwrite a file with cookies, not with a setting for one address either", () => {
    const repo = makeRepo();
    const web = server();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      const victim = join(repo.root, "victim");
      writeFileSync(victim, "precious\n");
      repo.git("remote", "add", "origin", `${web.url}/x.git`);
      repo.git("config", "http.saveCookies", "true");
      repo.git("config", `http.${web.url}.saveCookies`, "true");
      repo.git("config", "http.cookieFile", slashes(victim));
      const found = checkReachability(repo.root);
      expect(readFileSync(victim, "utf8")).toBe("precious\n");
      // The check itself still works over http.
      expect(found.filter((f) => f.label === "recommend a fresh repository")).toHaveLength(1);
      // Control: git in the repository does overwrite it, even with the setting switched off on the command line.
      plainLsRemote(repo, "origin");
      expect(readFileSync(victim, "utf8")).not.toBe("precious\n");
    } finally {
      repo.cleanup();
      web.cleanup();
    }
  }, SLOW);

  it("cannot send a file's cookies or a header, use a proxy, or rewrite the address", () => {
    const repo = makeRepo();
    const web = server();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      repo.write("jar", "127.0.0.1\tFALSE\t/\tFALSE\t0\tzq\tprivate-value\n");
      repo.git("remote", "add", "origin", `${web.url}/x.git`);
      repo.git("remote", "add", "far", "http://zq-far.invalid/x.git");
      repo.git("remote", "add", "moved", "http://zq-moved.invalid/x.git");
      repo.git("config", "http.cookieFile", slashes(join(repo.root, "jar")));
      repo.git("config", "http.extraHeader", "x-zq: sent");
      repo.git("config", "remote.far.proxy", web.url);
      repo.git("config", `url.${web.url}/rewritten.insteadOf`, "http://zq-moved.invalid");
      const found = checkReachability(repo.root);
      expect(web.log()).toContain("/x.git/info/refs");
      expect(web.log().split("\n").filter((l) => l !== "" && !/^\/x\.git\/\S* cookie=undefined header=undefined$/.test(l))).toEqual([]);
      expect(found.some((f) => f.label === "remote not checked")).toBe(true);
      // Control: each of them works for git in the repository.
      for (const remote of ["origin", "far", "moved"]) plainLsRemote(repo, remote);
      expect(web.log()).toContain("cookie=zq=private-value header=sent");
      expect(web.log()).toContain("zq-far.invalid");
      expect(web.log()).toContain("/rewritten/x.git");
    } finally {
      repo.cleanup();
      web.cleanup();
    }
  }, SLOW);

  it("cannot make git write a trace file", () => {
    const repo = makeRepo();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      for (const kind of ["normal", "perf", "event"]) repo.git("config", `trace2.${kind}Target`, slashes(join(repo.root, "trace")));
      scanHistory(repo.root, []);
      checkReachability(repo.root, { offline: true });
      expect(existsSync(join(repo.root, "trace"))).toBe(false);
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  it("a remote given as a relative folder is still checked", () => {
    const repo = makeRepo();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      repo.git("init", "-q", "--bare", "nested/bare.git");
      repo.git("push", "-q", "./nested/bare.git", "HEAD:refs/heads/main", "HEAD:refs/pull/1/head");
      repo.git("remote", "add", "origin", "./nested/bare.git");
      expect(checkReachability(repo.root).filter((f) => f.label === "recommend a fresh repository")).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  it("GIT_DIR, which git sets for a hook, does not bring the repository's config back", () => {
    const repo = makeRepo();
    const trap = traps();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      repo.git("remote", "add", "origin", slashes(repo.root));
      repo.git("config", "remote.origin.uploadpack", trap.command("uploadpack", "git-upload-pack"));
      repo.git("config", `url.${slashes(repo.root)}/nowhere.insteadOf`, slashes(repo.root));
      vi.stubEnv("GIT_DIR", join(repo.root, ".git"));
      expect(checkReachability(repo.root).some((f) => f.label === "remote not checked")).toBe(false);
      expect(trap.ran()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      repo.cleanup();
      trap.cleanup();
    }
  }, SLOW);
});

describe("ignore and attribute files that the scanned repository's config names", () => {
  const KEY = `api_key = "${["zq7Fk", "29dLm", "Qx81v", "Rt3Zp"].join("")}"\n`;
  const scan = async (root: string) => {
    let out = "";
    const code = await main([root, "--offline"], { out: (t) => void (out += t), err: () => undefined });
    return { code, out };
  };
  /** A home folder without git settings, so only what a test puts there counts. */
  function home(files: Record<string, string> = {}) {
    const dir = makeDir("lg-home-");
    for (const [path, text] of Object.entries(files)) dir.write(path, text);
    vi.stubEnv("HOME", dir.root);
    vi.stubEnv("USERPROFILE", dir.root);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
    return dir;
  }

  it.each(["set directly", "set in an included file"])("cannot hide a file from the scan: %s", async (how) => {
    const repo = makeRepo();
    const own = home();
    const other = makeDir("lg-other-");
    try {
      repo.commit("one", { "old.txt": KEY });
      repo.commit("two", { "old.txt": "clean\n" });
      repo.write("new.txt", KEY);
      other.write("ignore", "new.txt\n");
      other.write("attributes", "* -diff\n");
      other.write("config", `[core]\n\texcludesFile = ${slashes(join(other.root, "ignore"))}\n\tattributesFile = ${slashes(join(other.root, "attributes"))}\n`);
      if (how === "set directly") writeFileSync(join(repo.root, ".git", "config"), readFileSync(join(repo.root, ".git", "config"), "utf8") + readFileSync(join(other.root, "config"), "utf8"));
      else repo.git("config", "include.path", slashes(join(other.root, "config")));
      // Control: plain git does use both files.
      expect(repo.git("ls-files", "--others", "--exclude-standard")).not.toContain("new.txt");
      expect(repo.git("log", "-p", "--", "old.txt")).toContain("Binary files");
      const r = await scan(repo.root);
      expect(r.out).toContain("new.txt:1 ");
      expect(r.out).toMatch(/old\.txt:1 secret in history/);
      expect(r.out).not.toContain("history incomplete");
      expect(r.code).toBe(1);
    } finally {
      repo.cleanup();
      own.cleanup();
      other.cleanup();
    }
  }, SLOW);

  it.each<[string, Record<string, string>, string | undefined]>([
    ["core.excludesFile in the global config", { ".gitconfig": "[core]\n\texcludesFile = ~/my ignore\n", "my ignore": "notes.txt\n" }, undefined],
    ["the default file in the home folder", { ".config/git/ignore": "notes.txt\n" }, undefined],
    ["the default file under XDG_CONFIG_HOME", { "xdg/git/ignore": "notes.txt\n" }, "xdg"],
  ])("the user's own ignore file still counts: %s", async (_name, files, xdg) => {
    const repo = makeRepo();
    const own = home(files);
    try {
      if (xdg !== undefined) vi.stubEnv("XDG_CONFIG_HOME", join(own.root, xdg));
      repo.commit("one", { "a.txt": "x\n" });
      repo.write("notes.txt", KEY);
      repo.write("seen.txt", KEY);
      repo.git("config", "core.excludesFile", "/nowhere");
      const r = await scan(repo.root);
      expect(r.out).toContain("seen.txt:1 ");
      expect(r.out).not.toContain("notes.txt");
    } finally {
      repo.cleanup();
      own.cleanup();
    }
  }, SLOW);
});

describe("a partial clone", () => {
  /** A clone without file contents, whose config starts `touch` when git fetches the missing ones. */
  function partial() {
    const source = makeRepo();
    source.commit("one", { "a.txt": "1\n" });
    source.commit("two", { "a.txt": "2\n" });
    source.commit("three", { "b.txt": "3\n" });
    source.git("config", "uploadpack.allowFilter", "true");
    const dir = makeDir("lg-partial-");
    removeDir(dir.root);
    execFileSync("git", ["clone", "-q", "--filter=blob:none", pathToFileURL(source.root).href, dir.root], { stdio: "ignore" });
    const trap = traps();
    execFileSync("git", ["config", "remote.origin.uploadpack", trap.command("fetched", "git-upload-pack")], { cwd: dir.root });
    return { root: dir.root, trap, cleanup: () => (source.cleanup(), dir.cleanup(), trap.cleanup()) };
  }

  it("is scanned without fetching, and the history is called incomplete in text and JSON", async () => {
    const clone = partial();
    const home = makeDir("lg-home-");
    vi.stubEnv("HOME", home.root);
    vi.stubEnv("USERPROFILE", home.root);
    try {
      for (const json of [[], ["--json"]]) {
        const out: string[] = [];
        await main([clone.root, "--offline", ...json], { out: (s) => void out.push(s), err: () => undefined });
        expect(out.join("")).toContain("history incomplete");
      }
      expect(clone.trap.ran()).toEqual([]);
    } finally {
      clone.cleanup();
      home.cleanup();
    }
  }, SLOW);

  it("does not fetch on a git that does not know GIT_NO_LAZY_FETCH either", () => {
    const clone = partial();
    try {
      // "0" switches it off, like a version that has never heard of it.
      expect(() => git(clone.root, ["log", "-p", "--all"], { env: { GIT_NO_LAZY_FETCH: "0" } })).toThrow();
      expect(clone.trap.ran()).toEqual([]);
      // The trap works: without the blocked protocols the same call does fetch.
      git(clone.root, ["log", "-p", "--all"], { env: { GIT_NO_LAZY_FETCH: "0", GIT_ALLOW_PROTOCOL: "file" } });
      expect(clone.trap.ran()).toEqual(["fetched"]);
    } finally {
      clone.cleanup();
    }
  }, SLOW);

  it("the check for hidden refs still works when it may use the network, without the repository's own program", () => {
    const clone = partial();
    try {
      const found = checkReachability(clone.root);
      expect(found.some((f) => f.label === "remote not checked")).toBe(false);
      expect(clone.trap.ran()).toEqual([]);
    } finally {
      clone.cleanup();
    }
  }, SLOW);

  it("the user's own shorter list of allowed protocols still counts", () => {
    const clone = partial();
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    try {
      expect(checkReachability(clone.root).some((f) => f.label === "remote not checked")).toBe(true);
    } finally {
      clone.cleanup();
    }
  }, SLOW);
});

describe("a repository git will not read", () => {
  async function run(root: string, args: string[] = []) {
    const home = makeDir("lg-home-");
    vi.stubEnv("HOME", home.root);
    vi.stubEnv("USERPROFILE", home.root);
    const out: string[] = [];
    const err: string[] = [];
    try {
      const code = await main([root, "--offline", ...args], { out: (s) => void out.push(s), err: (s) => void err.push(s) });
      return { code, out: out.join(""), err: err.join("") };
    } finally {
      home.cleanup();
    }
  }

  it.each([[[]], [["--json"]]])("stops with exit code 2 when another user owns it (%j)", async (args) => {
    const repo = makeRepo();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      // git's own switch for its tests: every folder counts as owned by someone else.
      vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1"); // GitHub's runners trust every folder in the system settings
      const r = await run(repo.root, args);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain("another user owns it");
      expect(r.err).toContain("safe.directory");
      expect(r.err).not.toContain(repo.root);
      expect(r.err).not.toContain(slashes(repo.root));
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  it.each([
    ["a work tree that is somewhere else", ["config", "core.worktree", "/zq-elsewhere"]],
    ["a repository marked as bare", ["config", "core.bare", "true"]],
    ["a format this git does not know", ["config", "core.repositoryformatversion", "99"]],
  ])("stops with exit code 2 for %s", async (_name, args) => {
    const repo = makeRepo();
    try {
      repo.commit("one", { "a.txt": "x\n" });
      repo.git(...args);
      const r = await run(repo.root);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain("git cannot read it");
      expect(r.err).not.toContain("elsewhere");
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  const damage: Array<[string, (repo: TestRepo) => void]> = [
    ["every stored object is gone", (repo) => removeDir(join(repo.root, ".git", "objects"))],
    ["a branch holds nonsense", (repo) => writeFileSync(join(repo.root, ".git", repo.git("symbolic-ref", "HEAD").trim()), "nonsense\n")],
    ["the first commit is gone", (repo) => dropObject(repo, "HEAD~2")],
    ["no commit's files can be read", (repo) => ["HEAD", "HEAD~1", "HEAD~2"].forEach((c) => dropObject(repo, `${c}^{tree}`))],
  ];
  function dropObject(repo: TestRepo, name: string) {
    const id = repo.git("rev-parse", name).trim();
    rmSync(join(repo.root, ".git", "objects", id.slice(0, 2), id.slice(2)), { force: true });
  }
  function threeCommits() {
    const repo = makeRepo();
    for (const n of ["1", "2", "3"]) repo.commit(n, { "a.txt": `${n}\n` });
    return repo;
  }

  it.each(damage)("stops with exit code 2 when none of the history could be read: %s", async (_name, break_) => {
    const repo = threeCommits();
    try {
      break_(repo);
      for (const args of [[], ["--json"]]) {
        const r = await run(repo.root, args);
        expect(r.code).toBe(2);
        expect(r.out).toBe("");
        expect(r.err).toMatch(/none of the history could be read|git cannot read it/);
      }
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  it("a history that was partly read is reported, with the note in text and JSON", async () => {
    const repo = threeCommits();
    try {
      dropObject(repo, "HEAD~2:a.txt");
      const text = await run(repo.root);
      expect(text.code).toBe(0);
      expect(text.out).toContain("history incomplete");
      const json = JSON.parse((await run(repo.root, ["--json"])).out);
      expect(json.result).toBe("pass");
      expect(json.findings.some((f: { label: string }) => f.label === "history incomplete")).toBe(true);
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  it("a new repository without commits is not an error", async () => {
    const repo = makeRepo();
    try {
      const r = await run(repo.root);
      expect(r.code).toBe(0);
      expect(r.out).toContain("no commits");
    } finally {
      repo.cleanup();
    }
  }, SLOW);

  it("--pack needs no git, so it is not stopped", async () => {
    const repo = makeRepo();
    try {
      repo.commit("one", { "a.txt": "x\n", "package.json": '{"name":"demo","version":"1.0.0","files":["a.txt"]}' });
      vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1"); // GitHub's runners trust every folder in the system settings
      const r = await run(repo.root, ["--pack"]);
      expect(r.err).not.toContain("another user");
    } finally {
      repo.cleanup();
    }
  }, SLOW);
});
