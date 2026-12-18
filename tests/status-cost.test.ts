// The cost lines in `agent-autoloop status`, from the hub's completion-time totals. Failure cases: "today" is the
// machine's or UTC's day and not the rules' time zone; a price nobody reported is counted as zero, or rounds that didn't report
// are passed over in silence; a round that never started is counted, or one that's only waiting to try again; a week's worth
// of rounds is cut off at the first page of 60, or a run stuck in the queue since long ago ends the paging early.
// A run created before the reporting window can finish today behind many old completed runs. Tokens read from a cache, a
// small part of the price, aren't told apart, so a day mostly served from cache reads as many times what it cost.
// A historical page loses usage and retry counts from runs outside that page. A price under a cent that was reported
// faithfully still reads as nothing once rounded to two places.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { setup } from "./helpers.ts";
import { spendLines } from "../cli/spend.ts";
import { spendingOf } from "../host/state.ts";
import { dayStart } from "../kernel/cron.ts";
import { hubClient } from "../protocol/client.ts";

const home = setup("status-cost");
const now = Date.parse("2026-11-03T02:00:00Z"); // 10:00 in Asia/Shanghai
const ended = (at: string, usage: object | null) => ({ claimedAt: at, finishedAt: at, usage });

function spendLine(
  runs: { claimedAt: string | null; finishedAt: string | null; usage: object | null; attempts?: number }[],
  now: number,
  timezone: string,
) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE runs (claimed_at TEXT, finished_at TEXT, usage TEXT, attempts INTEGER)");
    const insert = db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)");
    for (const run of runs)
      insert.run(run.claimedAt, run.finishedAt, run.usage && JSON.stringify(run.usage), run.attempts ?? 0);
    return spendLines(
      spendingOf(<T>(sql: string, args: SQLInputValue[] = []) => db.prepare(sql).all(...args) as T[], now, timezone),
    ).join("\n");
  } finally {
    db.close();
  }
}

test("today is the rules' day; each figure says how many rounds didn't report it", () => {
  const runs = [
    ended("2026-11-03T01:00:00Z", { input: 5000, output: 5000, cached: 4000 }),
    ended("2026-11-03T00:30:00Z", null),
    // 01:00 on the 3rd in Shanghai: today there, though it's still the 2nd in UTC.
    ended("2026-11-02T17:00:00Z", { input: 1000, output: 234, cost: 0.5 }),
    // 18:00 on the 2nd in Shanghai: this week, not today.
    ended("2026-11-02T10:00:00Z", { input: 10000, output: 0, cost: 1 }),
    ended("2026-10-28T02:00:00Z", { input: 1, output: 1, cost: 0 }),
    // Eight days ago: past the week.
    ended("2026-10-26T02:00:00Z", { input: 999999, output: 999999, cost: 99 }),
  ];
  assert.equal(
    spendLine(runs, now, "Asia/Shanghai"),
    "今天      3 轮 · 1.1 万 Token（其中缓存 36%；1 轮没上报） · $0.50（2 轮没上报）\n" +
      "最近 7 天 5 轮 · 2.1 万 Token（其中缓存 19%；1 轮没上报） · $1.50（2 轮没上报）",
  );
});

test("rounds recorded before input counted the cache don't show a share of more than all of it", () => {
  // Claude's input once left its cache out while cached took in reads and writes.
  const old = [ended("2026-11-03T01:00:00Z", { input: 10, output: 2, cached: 60000 })];
  assert.equal(
    spendLine(old, now, "Asia/Shanghai"),
    "今天      1 轮 · 12 Token · 费用没上报\n最近 7 天 1 轮 · 12 Token · 费用没上报",
  );
});

test("nothing reported, nothing run and a cost under a cent are each said as what they are, not as zero", () => {
  const quiet = [ended("2026-11-03T01:00:00Z", null), ended("2026-11-03T01:30:00Z", {})];
  assert.equal(
    spendLine(quiet, now, "Asia/Shanghai"),
    "今天      2 轮 · Token 没上报 · 费用没上报\n最近 7 天 2 轮 · Token 没上报 · 费用没上报",
  );
  assert.equal(spendLine([], now, "Asia/Shanghai"), "今天      0 轮\n最近 7 天 0 轮");
  // Reported, and cheap: to two places this day would read as nothing at all.
  assert.equal(
    spendLine([ended("2026-11-03T01:00:00Z", { input: 10, output: 2, cost: 0.004 })], now, "Asia/Shanghai"),
    "今天      1 轮 · 12 Token · <$0.01\n最近 7 天 1 轮 · 12 Token · <$0.01",
  );
  // A whole cent is a cent, and is written as one rather than as a range.
  assert.equal(
    spendLine([ended("2026-11-03T01:00:00Z", { input: 10, output: 2, cost: 0.01 })], now, "Asia/Shanghai"),
    "今天      1 轮 · 12 Token · $0.01\n最近 7 天 1 轮 · 12 Token · $0.01",
  );
  // A price of zero was reported as zero, and that is what it says.
  assert.equal(
    spendLine([ended("2026-11-03T01:00:00Z", { input: 10, output: 2, cost: 0 })], now, "Asia/Shanghai"),
    "今天      1 轮 · 12 Token · $0.00\n最近 7 天 1 轮 · 12 Token · $0.00",
  );
});

test("only rounds that ended count: not one still going, one waiting to try again, or one stopped before it started", () => {
  const at = "2026-11-03T01:00:00Z";
  const runs = [
    { claimedAt: at, finishedAt: null, usage: null },
    { claimedAt: null, finishedAt: null, usage: { input: 5, output: 5 } },
    { claimedAt: null, finishedAt: null, usage: null, attempts: 1 },
    { claimedAt: null, finishedAt: at, usage: null, attempts: 0 },
    // Stopped while waiting to try again, with or without usage from the first try.
    { claimedAt: null, finishedAt: at, usage: null, attempts: 1 },
    { claimedAt: null, finishedAt: at, usage: { input: 5, output: 5 } },
  ];
  assert.equal(
    spendLine(runs, now, "Asia/Shanghai"),
    "今天      2 轮 · 10 Token（1 轮没上报） · 费用没上报\n最近 7 天 2 轮 · 10 Token（1 轮没上报） · 费用没上报",
  );
});

test("status includes runs beyond the first page, including old runs that finish today", async () => {
  const hub = await import("./hub.ts");
  const { serve } = await import("../host/http.ts");
  const server = serve(0);
  await new Promise((resolve) => server.once("listening", resolve));
  after(() => {
    server.closeAllConnections();
    server.close();
    hub.db.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const owner = hub.addKey("owner", "reader");
  writeFileSync(join(home, "config.json"), JSON.stringify({ url, owner }));
  const clock = Date.now();
  const DAY = 86400_000;
  const round = (id: string, at: number, usage: object) => {
    hub.ingest("app", { id, type: "feedback.new", subject: id }, at);
    const job = hub.claimNext("w1", `claim-${id}`, at)!;
    hub.finish(job.run, job.token, { outcome: "done", summary: "好了", usage }, at);
  };
  // Its worker never comes: from nine days ago on it's "active", so it shows at the tail of the first page.
  hub.ingest("ops", { id: "stuck", type: "alert.raised", subject: "stuck" }, clock - 9 * DAY);
  round("old", clock - 8 * DAY, { input: 1000, output: 0, cost: 9 });
  for (let i = 0; i < 65; i++) round(`week-${i}`, clock - 3 * DAY, { input: 10, output: 0, cost: 0.01 });
  round("today", dayStart(clock, "Asia/Shanghai") + 1, { input: 100, output: 0, cost: 1 });

  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../bin/agent-autoloop.ts"), "status"],
    { env: process.env },
  );
  const lines = stdout.split("\n");
  assert.match(lines[0], /^等你 /);
  assert.deepEqual(lines.slice(1, 3), ["今天      1 轮 · 100 Token · $1.00", "最近 7 天 66 轮 · 750 Token · $1.65"]);

  hub.ingest("app", { id: "retry", type: "feedback.new", subject: "retry" }, clock);
  const retry = hub.claimNext("w1", "retry", clock)!;
  hub.finish(retry.run, retry.token, { outcome: "failed", usage: { input: 4, output: 2 } }, clock);
  const client = hubClient(url, owner);
  const current = await client.state();
  const older = await client.state(current.nextBefore);
  assert.ok(older.runs.every((run: { id: number }) => run.id < current.nextBefore));
  assert.deepEqual(older.spending, current.spending);
  assert.deepEqual(older.totals, current.totals);
  assert.equal(older.totals.doneToday, 1);
  assert.equal(older.totals.retrying, 1);
  assert.equal(older.totals.usage.input, 1754);
  assert.equal(older.totals.usage.output, 2);
  assert.deepEqual(older.lines.find((line: { id: string }) => line.id === "意见").totals.usage, {
    input: 754,
    output: 2,
    cost: 1.65,
  });
  assert.deepEqual(older.agents.find((agent: { id: string }) => agent.id === "a1").totals.usage, older.totals.usage);

  for (const table of ["run_events", "runs", "events", "seen", "cards", "deliveries", "timers"] as const)
    hub.fixtureClear(table);
  hub.ingest("app", { id: "long", type: "feedback.new", subject: "long" }, clock - 9 * DAY);
  const long = hub.claimNext("w1", "long", clock - 9 * DAY)!;
  for (let i = 0; i < 61; i++) round(`old-${i}`, clock - 8 * DAY, { cost: 1 });
  hub.finish(long.run, long.token, { outcome: "done", usage: { input: 1000, cost: 9 } }, clock);
  const recent = await promisify(execFile)(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../bin/agent-autoloop.ts"), "status"],
    { env: process.env },
  );
  assert.deepEqual(recent.stdout.split("\n").slice(1, 3), [
    "今天      1 轮 · 1000 Token · $9.00",
    "最近 7 天 1 轮 · 1000 Token · $9.00",
  ]);

  hub.ingest("app", { id: "offline", type: "feedback.new", subject: "offline" }, clock);
  const offline = hub.claimNext("w1", "offline", clock)!;
  hub.started(offline.run, offline.token, { session: "offline" }, clock);
  hub.finish(offline.run, offline.token, { outcome: "failed", error: "offline" }, clock);
  const queued = await client.state();
  assert.equal(queued.totals.retrying, 1);
  hub.cancel(offline.run, clock);
  const stopped = await client.state();
  for (const period of ["today", "week"] as const) {
    const before = queued.spending[period];
    assert.deepEqual(stopped.spending[period], {
      ...before,
      rounds: before.rounds + 1,
      missingTokens: before.missingTokens + 1,
      missingCost: before.missingCost + 1,
    });
  }
});
