import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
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

describe("a partial clone", () => {
  /** A clone without file contents, whose config starts `touch` when git fetches the missing ones. */
  function partial() {
    const source = makeRepo();
    source.commit("one", { "a.txt": "1\n" });
    source.commit("two", { "a.txt": "2\n" });
    source.git("config", "uploadpack.allowFilter", "true");
    const dir = makeDir("lg-partial-");
    removeDir(dir.root);
    execFileSync("git", ["clone", "-q", "--no-checkout", "--filter=blob:none", pathToFileURL(source.root).href, dir.root], { stdio: "ignore" });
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
