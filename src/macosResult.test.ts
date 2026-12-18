import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain ES module in scripts/, used by the workflow; tests are not type-checked in the build.
import { pickJobsRun } from "../scripts/macos-result.mjs";

describe("macOS result: pickJobsRun", () => {
  it("picks the newest matching run for this commit and event", () => {
    const runs = [
      { id: 1, head_sha: "aaa", event: "pull_request" },
      { id: 3, head_sha: "aaa", event: "schedule" },
      { id: 2, head_sha: "aaa", event: "pull_request" },
      { id: 4, head_sha: "bbb", event: "pull_request" },
    ];
    expect(pickJobsRun(runs, { sha: "aaa", event: "pull_request" })?.id).toBe(2);
  });

  it("returns null when no run matches", () => {
    expect(pickJobsRun([{ id: 1, head_sha: "aaa", event: "push" }], { sha: "aaa", event: "pull_request" })).toBeNull();
  });
});
