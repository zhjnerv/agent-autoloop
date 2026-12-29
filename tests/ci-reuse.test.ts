// Failure modes: trusting a different base, tree, fork, or a matrix with missing, skipped or incomplete work.
import assert from "node:assert/strict";
import { test } from "node:test";
import { verified } from "../scripts/ci-reuse.ts";

test("reuse requires a squash of a checked head on its exact base and a successful full matrix", async () => {
  const repo = "owner/example",
    sha = "merged";
  const pr = {
    base: { ref: "main", sha: "base" },
    head: { repo: { full_name: repo }, sha: "head" },
    number: 8,
    merged_at: "today",
    merge_commit_sha: sha,
  };
  const source = { tree: { sha: "tree" } };
  const run = {
    id: 1,
    status: "completed",
    event: "pull_request",
    conclusion: "success",
    head_sha: "head",
    head_repository: { full_name: repo },
  };
  const jobs = ["ubuntu", "macos", "windows"].map((os) => ({
    name: `check (${os}-latest)`,
    conclusion: "success",
    steps: [{ name: "verified-pr-8-base", conclusion: "success" }],
  }));
  const data: Record<string, unknown> = {
    "commits/merged/pulls": [pr],
    "git/commits/merged": { parents: [{ sha: "base" }], tree: { sha: "tree" } },
    "git/commits/head": source,
    "actions/workflows/check.yml/runs?event=pull_request&head_sha=head&per_page=1": { workflow_runs: [run] },
    "actions/runs/1/jobs": { jobs },
  };
  const proof = () => verified(repo, sha, async (key) => data[key]);
  assert.equal(await proof(), true);
  for (const [obj, key, value] of [
    [pr.base, "sha", "older"],
    [pr.head.repo, "full_name", "fork"],
    [source.tree, "sha", "else"],
    [run, "status", "in_progress"],
    [jobs[1].steps[0], "conclusion", "skipped"],
    [jobs[2], "conclusion", "failure"],
  ] as const) {
    const original = Reflect.get(obj, key);
    Reflect.set(obj, key, value);
    assert.equal(await proof(), false);
    Reflect.set(obj, key, original);
  }
  jobs.pop();
  assert.equal(await proof(), false);
});
