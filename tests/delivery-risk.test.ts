// Failure modes: a directory name forces review of a harmless edit, changes outside the directory go unseen,
// a missing or broken local classifier grants exemptions, or an exemption bypasses the declared agent or review label.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { settings } from "../plugins/delivery/project.ts";
import { reviewDelivery, sharedPolicy } from "../plugins/delivery/review.ts";
import { classifyRisk } from "../plugins/delivery/risk.ts";
import { ledger, renderRound } from "../plugins/delivery/review-ledger.ts";

const config = settings({
  repo: "example/app",
  internal: ["docs.md"],
  review: { points: "README.md", xhigh: ["重要.ts"], agents: { bot: null }, trusted: [1] },
});
const posix = { skip: process.platform === "win32" };
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "review-risk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test");
    return git("rev-parse", "HEAD");
  };
  const file = (name: string, value: string | Buffer) => writeFileSync(join(repo, name), value);
  file("重要.ts", "  first\nunchanged\nlast\n");
  file("docs.md", "remove me\n");
  const main = commit();
  const command = join(root, "trusted");
  function install(code: string) {
    writeFileSync(
      command,
      `#!/usr/bin/env node
const {repo,changes}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const low=()=>console.log(JSON.stringify({risk:"low",reason:"checked"}));
${code}`,
      { mode: 0o755 },
    );
  }
  function check(head: string, agent = "bot", riskCommand: string | undefined = command, force = false) {
    return reviewDelivery(
      join(repo, ".git"),
      root,
      main,
      { number: 7, head: { sha: head }, body: "", labels: force ? [{ name: "deliver-review" }] : [] },
      config,
      {
        api: async () => assert.fail("verification should not write"),
        statuses: () => [{ context: "delivery-agent/7", state: "success", description: agent, creator: { id: 1 } }],
        reviewerId: () => 1,
        verifyOnly: true,
        riskCommand: riskCommand === "legacy" ? undefined : riskCommand,
      },
    );
  }
  return {
    root,
    repo,
    main,
    command,
    commit,
    file,
    install,
    check,
    classify: (head: string) => classifyRisk(join(repo, ".git"), main, head, config, command),
  };
}
test("route from the final diff with exact old and new files and zero-context line ranges", posix, async (t) => {
  const { file, commit, check, install, command, classify } = setup(t);
  install(`const [c] = changes;
    if(changes.some(f=>f.after?.includes("send()"))) console.log('{"risk":"high","reason":"send"}');
    else if(repo==="example/app" && c.sensitive && c.path==="重要.ts" && c.before==="  first\\nunchanged\\nlast\\n" && c.after===" first\\nunchanged\\n" &&
      JSON.stringify(c.hunks)===JSON.stringify([{oldStart:1,oldCount:1,newStart:1,newCount:1},{oldStart:3,oldCount:1,newStart:2,newCount:0}])) low();`);
  file("重要.ts", " first\nunchanged\n");
  const simple = commit();
  assert.deepEqual(await check(simple), { exempt: "bot" });
  assert.deepEqual(await check(simple, "bot", "legacy"), { changed: true });
  assert.deepEqual(await check(simple, "other"), { changed: true });
  assert.deepEqual(await check(simple, "bot", command, true), { changed: true });
  file("new.ts", "send()");
  const risky = commit();
  assert.equal(classify(risky).risk, "high");
  assert.deepEqual(await check(risky), { changed: true });
});
test("agent rules also cover removed prose in content mode, bad responses never exempt", posix, async (t) => {
  const { repo, commit, check, install } = setup(t);
  rmSync(join(repo, "docs.md"));
  const head = commit();
  install('if(changes[0].after===null && changes[0].before==="remove me\\n")low()');
  assert.deepEqual(await check(head, "other", "legacy"), { docsOnly: true });
  assert.deepEqual(await check(head), { exempt: "bot" });
  assert.deepEqual(await check(head, "other"), { changed: true });
  for (const command of ["", "relative", join(repo, "missing")])
    assert.deepEqual(await check(head, "bot", command), { changed: true });
  for (const code of [
    "low(); process.exitCode=1",
    "low();low()",
    "console.log('bad')",
    'console.log(\'{\\"risk\\":\\"low\\"}\')',
  ]) {
    install(code);
    assert.deepEqual(await check(head), { changed: true });
  }
});
test("unsupported changes do not disappear from an otherwise low risk diff", posix, (t) => {
  const { repo, file, commit, install, classify } = setup(t);
  install("low()");
  file("new.ts", "ok");
  const text = commit();
  assert.equal(classify(text).risk, "low");
  chmodSync(join(repo, "重要.ts"), 0o755);
  assert.equal(classify(commit()).risk, "unknown");
  chmodSync(join(repo, "重要.ts"), 0o644);
  file("file.png", Buffer.from([0, 1, 2]));
  assert.equal(classify(commit()).risk, "unknown");
  rmSync(join(repo, "file.png"));
  symlinkSync("new.ts", join(repo, "link"));
  assert.equal(classify(commit()).risk, "unknown");
});

test("agent-only routing requires an explicit trusted exemption, even for unusual diffs", posix, async (t) => {
  const { root, repo, main, commit, file } = setup(t);
  const policy = sharedPolicy({
    trusted_submitters: [42],
    reviewers: { reviewer: { model: "model", effort: "medium" } },
    agents: { builder: [] },
    default: ["reviewer"],
    low_risk: [],
  });
  const check = (head: string, name: string, creator = 42, force = false, verifyOnly = true) =>
    reviewDelivery(
      join(repo, ".git"),
      root,
      main,
      { number: 7, head: { sha: head }, body: "", labels: force ? [{ name: "deliver-review" }] : [] },
      config,
      {
        api: async () => assert.fail("must not write"),
        statuses: () => [
          { context: "delivery-agent/7", state: "success", description: name, creator: { id: creator } },
        ],
        reviewerId: () => 42,
        policy,
        verifyOnly,
        reviewByAgent: true,
        onReview: () => assert.fail("unexpected reviewer"),
      },
    );
  rmSync(join(repo, "docs.md"));
  const docs = commit();
  file("重要.ts", "privileged change");
  const sensitive = commit();
  file("binary", Buffer.from([0, 1, 2]));
  const binary = commit();
  for (const head of [docs, sensitive, binary]) {
    assert.deepEqual(await check(head, "builder", 42, false, false), { exempt: "builder" });
    assert.deepEqual(await check(head, "builder"), { exempt: "builder" });
    for (const agent of ["other", "mixed", "unknown", ""])
      assert.deepEqual(await check(head, agent), { changed: true });
    assert.deepEqual(await check(head, "builder", 1), { changed: true });
    assert.deepEqual(await check(head, "builder", 42, true), { changed: true });
  }
});

test("agent routing verifies fixes but never runs risk classifiers or automatic fix rechecks", posix, async (t) => {
  const { root, repo, main, file, commit, command, install } = setup(t);
  let currentMain = main;
  file("other.ts", "first");
  const first = commit();
  const policy = sharedPolicy({
    trusted_submitters: [42],
    reviewers: { audit: { model: "m", effort: "high" } },
    agents: { builder: [] },
    default: ["audit"],
  });
  const base = ledger("");
  const body = base
    .append(
      renderRound(base, "audit/m", ["high"], first, [
        { level: "medium", title: "other.ts:1 内容错误", how: "读取", text: "结果不符" },
      ]),
    )
    .replace(/处理：$/m, "处理：已修改 修复内容错误");
  const proof = ledger(body).rounds[0].digest;
  const check = (sha: string, description: string, riskCommand?: string) =>
    reviewDelivery(join(repo, ".git"), root, currentMain, { number: 7, head: { sha }, body, labels: [] }, config, {
      api: async () => assert.fail("no writes"),
      reviewerId: () => 42,
      policy,
      verifyOnly: true,
      reviewByAgent: true,
      riskCommand,
      statuses: (h) => [
        { context: "delivery-agent/7", state: "success", description, creator: { id: 42 } },
        ...(h === first
          ? [{ context: "delivery-round/7/1", state: "success", description: proof, creator: { id: 42 } }]
          : []),
      ],
    });
  const missing = await check(first, "builder");
  assert.ok("blocked" in missing && /还没有新的代码提交/.test(missing.blocked));
  file("other.ts", "second");
  const next = commit();
  const called = join(root, "called");
  install(
    `require("node:fs").writeFileSync(${JSON.stringify(called)}, "unexpected"); console.log(JSON.stringify({risk:"high",reason:"guard"}))`,
  );
  assert.deepEqual(await check(next, "builder", command), { exempt: "builder" });
  assert.deepEqual(await check(next, "other", command), []);
  assert.equal(existsSync(called), false);
  install("low()");
  assert.deepEqual(await check(next, "other", command), []);
  file("重要.ts", "changed");
  assert.deepEqual(await check(commit(), "other"), []);
  // Replay only the reviewed change on a newer main, with no fix.
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  git("switch", "-q", "-c", "upstream", main);
  file("unrelated.ts", "main moved");
  currentMain = commit();
  git("switch", "-q", "-c", "topic", first);
  git("rebase", "-q", currentMain);
  const replayed = git("rev-parse", "HEAD");
  for (const agent of ["builder", "other"]) assert.deepEqual(await check(replayed, agent), missing);
  file("other.ts", "actual fix");
  assert.deepEqual(await check(commit(), "builder"), { exempt: "builder" });
});
