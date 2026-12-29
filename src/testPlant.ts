import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeDir } from "./testRepos.js";

/** Test helper only (excluded from the build): programs that a hostile repository could carry. Each one only leaves a marker file. */
export interface Plants {
  /** Puts a program called `name` (git, npm, node) into `dir`. */
  add(dir: string, name: string): void;
  /** Must be in the environment of whatever may start a planted program. */
  env: Record<string, string>;
  /** True once any of them has been started. */
  ran(): boolean;
  cleanup(): void;
}

/**
 * On Windows the planted .exe is a copy of curl, which is part of Windows, so Smart App Control lets it start; a freshly compiled
 * program is sometimes refused, and a test would then pass for the wrong reason. curl reads its settings file before its arguments, and
 * the `stderr` setting creates the marker whatever the arguments are.
 */
export function newPlants(): Plants {
  const own = makeDir("lg-plants-");
  const marker = join(own.root, "ran");
  const shown = marker.split("\\").join("/");
  own.write(".curlrc", `stderr = "${shown}"\n`);
  return {
    add(dir, name) {
      mkdirSync(dir, { recursive: true });
      if (process.platform !== "win32") {
        writeFileSync(join(dir, name), `#!/bin/sh\n: > '${shown}'\n`);
        chmodSync(join(dir, name), 0o755);
        return;
      }
      copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "curl.exe"), join(dir, `${name}.exe`));
      writeFileSync(join(dir, `${name}.cmd`), `@echo x>"${marker}"\r\n`);
    },
    env: { CURL_HOME: own.root },
    ran: () => existsSync(marker),
    cleanup: own.cleanup,
  };
}

/** A copy of the environment without the switch that stops Windows from looking in the current folder first, whatever its letter case. */
export function envWithoutSwitch(changes: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== "nodefaultcurrentdirectoryinexepath"));
  for (const [key, value] of Object.entries(changes)) {
    const existing = process.platform === "win32" ? Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase()) : key;
    env[existing ?? key] = value;
  }
  return env;
}

/** Runs `body` with `changes` in this process's environment and the switch removed from it, then puts everything back. */
export function withoutSwitch<T>(changes: Record<string, string>, body: () => T): T {
  const before = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.toLowerCase() === "nodefaultcurrentdirectoryinexepath") delete process.env[key];
  Object.assign(process.env, changes);
  try {
    return body();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
}
