import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo } from "../testRepos.js";
import { scanHistory } from "./history.js";
import { scanSecrets } from "./secrets.js";

// Fake keys are built by concatenation so this file holds nothing key-shaped.
const FAKE_AWS = "AKI" + "A" + "ZQSENTINEL7731" + "XY";
const HIGH_ENTROPY = "q8Zr3KxT9vLm2WpYb7NcD4hJf6GsA1eU";
const SLOW = 120_000;

/** A notebook as Jupyter writes it: one JSON string per source or output line. */
function notebook(source: string[], output: string[]): string {
  const cell = { cell_type: "code", execution_count: 1, metadata: {}, source, outputs: [{ output_type: "stream", name: "stdout", text: output }] };
  return JSON.stringify({ cells: [cell], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1) + "\n";
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function scan(name: string, text: string) {
  const root = mkdtempSync(join(tmpdir(), "lg-nb-"));
  dirs.push(root);
  writeFileSync(join(root, name), text);
  return scanSecrets(root);
}

/** The 1-based line of the file that holds the marker. */
const lineOf = (text: string, marker: string) => text.split("\n").findIndex((l) => l.includes(marker)) + 1;

describe("secrets in Jupyter notebooks", () => {
  const cases: Array<[string, string, string]> = [
    ["a key right after an escaped line break", `loading\n${FAKE_AWS}\n`, FAKE_AWS],
    ["a key right after an escaped tab", `id\t${FAKE_AWS}\n`, FAKE_AWS],
    ["a value in escaped quotes after a keyword", `api_key = "${HIGH_ENTROPY}"\n`, HIGH_ENTROPY],
    ["a printed JSON object", `{"token": "${HIGH_ENTROPY}"}\n`, HIGH_ENTROPY],
  ];

  it.each(cases)("blocks %s, with file and line and no value", (_name, printed, secret) => {
    const text = notebook(["print(config)"], [printed]);
    const findings = scan("analysis.ipynb", text);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ category: "secret", severity: "block", file: "analysis.ipynb", line: lineOf(text, secret) });
    expect(JSON.stringify(findings)).not.toContain(secret);
  });

  it("finds a key in cell source too", () => {
    const text = notebook([`password = "${HIGH_ENTROPY}"\n`], []);
    expect(scan("a.IPYNB", text)).toHaveLength(1);
  });

  it("reports nothing for an ordinary notebook, including escaped text and image data", () => {
    const image = "iVBORw0KGgo" + "AAAANSUhEUgAAAAEAAAAB".repeat(200) + "\n";
    const text = notebook(['name = "demo"\n', 'print(f"token count: {n}")\n'], ["token count: 12\n", 'api_key = "your-key-here"\n', image, "C:\\data\\new\n"]);
    expect(scan("clean.ipynb", text)).toEqual([]);
  });

  it("survives a file that is not valid JSON", () => {
    expect(scan("broken.ipynb", '"unterminated \\\n{"a": "\\q"}\n')).toEqual([]);
  });

  it("stays fast on a long line of quotes that never close", () => {
    const line = String.fromCharCode(92, 34).repeat(100_000);
    const started = Date.now();
    expect(scan("hostile.ipynb", line)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  }, SLOW);

  it("keeps a keyword with the value a tab away from it", () => {
    const text = notebook(["print(config)"], [`api_key:\t${HIGH_ENTROPY}\n`]);
    expect(scan("tab.ipynb", text)).toHaveLength(1);
  });

  it("reads a notebook made large by saved pictures, which other files that size are not", () => {
    const picture = "iVBORw0KGgo" + "AAAANSUhEUgAAAAEAAAAB".repeat(60_000) + "\n";
    const text = notebook(["plot()"], [picture, `loading\n${FAKE_AWS}\n`]);
    expect(text.length).toBeGreaterThan(1024 * 1024);
    expect(scan("plots.ipynb", text)).toMatchObject([{ severity: "block", line: lineOf(text, FAKE_AWS) }]);
    expect(scan("plots.txt", text)).toEqual([]);
  }, SLOW);

  it("does not change how other files are read", () => {
    expect(scan("log.json", JSON.stringify({ text: `loading\n${FAKE_AWS}` }))).toEqual([]);
  });

  it("finds it in history after the notebook is deleted", () => {
    const repo = makeRepo();
    try {
      const text = notebook(["print(key)"], [`loading\n${FAKE_AWS}\n`]);
      repo.commit("add notebook", { "n.ipynb": text });
      repo.git("rm", "-q", "n.ipynb");
      repo.commit("remove notebook");
      const sha = repo.git("rev-parse", "--short", "HEAD~1").trim();
      expect(scanHistory(repo.root, [])).toEqual([
        { category: "history", severity: "block", file: `${sha}:n.ipynb`, line: lineOf(text, FAKE_AWS), label: "secret in history", entry: null },
      ]);
    } finally {
      repo.cleanup();
    }
  }, SLOW);
});
