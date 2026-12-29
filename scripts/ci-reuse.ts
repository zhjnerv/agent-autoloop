// A main rerun always retests. A missing PR, a changed base or an incomplete matrix does too.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export async function verified(repo: string, sha: string, get: (path: string) => Promise<any>) {
  const prs = (await get(`commits/${sha}/pulls`)).filter((p: any) => p.merged_at && p.merge_commit_sha === sha);
  if (prs.length !== 1) return false;
  const [pr] = prs;
  if (pr.base.ref !== "main" || pr.head.repo?.full_name !== repo) return false;
  const head = pr.head.sha,
    base = pr.base.sha;
  const [merged, source, runs] = await Promise.all([
    get(`git/commits/${sha}`),
    get(`git/commits/${head}`),
    get(`actions/workflows/check.yml/runs?event=pull_request&head_sha=${head}&per_page=1`),
  ]);
  if (merged.parents.length !== 1 || merged.parents[0].sha !== base || merged.tree.sha !== source.tree.sha)
    return false;
  const [run] = runs.workflow_runs;
  if (
    run?.status !== "completed" ||
    run.event !== "pull_request" ||
    run.head_sha !== head ||
    run.head_repository?.full_name !== repo ||
    run.conclusion !== "success"
  )
    return false;
  const { jobs } = await get(`actions/runs/${run.id}/jobs`);
  const marker = `verified-pr-${pr.number}-${base}`;
  return ["ubuntu-latest", "macos-latest", "windows-latest"].every((os) =>
    jobs.some(
      (job: any) =>
        job.name === `check (${os})` &&
        job.conclusion === "success" &&
        job.steps.some((step: any) => step.name === marker && step.conclusion === "success"),
    ),
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const env = process.env;
  let reuse = false;
  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_RUN_ATTEMPT === "1") {
    const repo = env.GITHUB_REPOSITORY!;
    try {
      reuse = await verified(repo, env.GITHUB_SHA!, async (path) => {
        const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
          headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("Could not read check evidence");
        return response.json();
      });
    } catch {
      console.log("Cannot confirm PR checks. Running tests.");
    }
  }
  console.log(reuse ? "Reusing completed PR matrix." : "Running main checks.");
  appendFileSync(env.GITHUB_OUTPUT!, `reuse=${reuse}\n`);
}
