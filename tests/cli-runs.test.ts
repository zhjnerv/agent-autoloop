// Listing earlier runs with `agent-autoloop runs`. Failure modes: only the newest page is ever read, so a rule's runs
// from yesterday never show and `why` can't be given their number; a run still going, or an old one still unsettled that the
// hub adds to its first page, is listed twice or out of order; the next page skips or repeats a run; a page number that
// isn't one reaches the hub; a new CLI can't page on an older hub or silently ignores a failed history request; a newer
// hub's next-page cursor is thrown away, so only the first group of a rule's runs is ever reachable; the shell drops the
// rule filter when a printed next-page command is copied; an empty list outside a rule prints a broken sentence.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { HubError } from "../protocol/client.ts";
import { findRuns, readRuns, runsText } from "../cli/runs.ts";

const now = "2026-11-10T02:00:00.000Z";
const run = (id: number, rule: string, state = "done") => ({
  id,
  rule,
  state,
  attempts: 0,
  claimedAt: now,
  finishedAt: state === "claimed" || state === "queued" ? null : now,
  notBefore: null,
  summary: `第 ${id} 轮的结果`,
  error: "",
  events: [],
});
const ids = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

/** A hub of `total` runs, newest first, in pages of 60 the way /v1/state gives them; every seventh is rule B. */
function hub(total: number, active: ReturnType<typeof run>[] = []) {
  const asked: (number | undefined)[] = [];
  const all = ids(total, 1).map((id) => run(id, id % 7 === 0 ? "B" : "A"));
  const page = async (before?: number) => {
    asked.push(before);
    const older = all.filter((one) => before === undefined || one.id < before);
    const shown = older.slice(0, 60);
    const hasMore = older.length > 60;
    const extra = before === undefined ? active.filter((one) => !shown.some((s) => s.id === one.id)) : [];
    const runs = [...shown.map((one) => active.find((a) => a.id === one.id) ?? one), ...extra].sort(
      (a, b) => b.id - a.id,
    );
    return { now, timezone: "Asia/Shanghai", runs, hasMore, nextBefore: hasMore ? shown[59].id : null };
  };
  return { page, asked };
}

test("a rule's runs older than the first page are found, and the next page starts after the last one shown", async () => {
  const { page } = hub(300);
  const found = await findRuns(page, { rule: "B" });
  assert.deepEqual(
    found.runs.map((one) => one.id),
    ids(300, 1)
      .filter((id) => id % 7 === 0)
      .slice(0, 20),
  );
  assert.equal(found.more, found.runs.at(-1)!.id);
  const next = await findRuns(page, { rule: "B", before: found.more! });
  assert.deepEqual(
    next.runs.map((one) => one.id),
    ids(found.more! - 1, 1)
      .filter((id) => id % 7 === 0)
      .slice(0, 20),
  );
  const last = await findRuns(page, { rule: "B", before: next.more! });
  assert.deepEqual(
    last.runs.map((one) => one.id),
    [14, 7],
  );
  assert.equal(last.more, null);
});

test("a newer hub answers one rule's runs in one request, an older one pages, and a failed request is reported", async () => {
  const { page } = hub(100);
  const newer = {
    state: page,
    ruleRuns: async (rule?: string, before?: number) => {
      const older = ids(40, 1).filter((id) => id % 7 === 0 && (before === undefined || id < before));
      return {
        now,
        timezone: "Asia/Shanghai",
        runs: older.slice(0, 3).map((id) => run(id, rule!)),
        hasMore: older.length > 3,
        nextBefore: older.length > 3 ? older[2] : null,
      };
    },
  };
  const first = await readRuns(newer, "B");
  assert.deepEqual(
    first.runs.map((one: any) => one.id),
    [35, 28, 21],
  );
  assert.equal(first.more, 21);
  const rest = await readRuns(newer, "B", first.more!);
  assert.deepEqual(
    rest.runs.map((one: any) => one.id),
    [14, 7],
  );
  assert.equal(rest.more, null);
  const old = {
    state: page,
    ruleRuns: async () => {
      throw new HubError(404, "没有这个地址");
    },
  };
  const found = await readRuns(old, "B", 50);
  assert.deepEqual(
    found.runs.map((run: any) => run.id),
    [49, 42, 35, 28, 21, 14, 7],
  );
  await assert.rejects(
    readRuns(
      {
        ...old,
        ruleRuns: async () => {
          throw new HubError(500, "读取失败");
        },
      },
      "B",
    ),
    { status: 500 },
  );
});

test("a newer hub answers runs across rules in one request", async () => {
  const asked: { rule?: string; before?: number }[] = [];
  const newer = {
    state: async () => {
      throw new Error("the full state endpoint must not be read");
    },
    ruleRuns: async (rule?: string, before?: number) => {
      asked.push({ rule, before });
      return { now, timezone: "Asia/Shanghai", runs: [run(9, "A"), run(8, "B")], nextBefore: 8 };
    },
  };
  const found = await readRuns(newer, undefined, 10);
  assert.deepEqual(
    found.runs.map((one: any) => one.id),
    [9, 8],
  );
  assert.equal(found.more, 8);
  assert.deepEqual(asked, [{ rule: undefined, before: 10 }]);
});

test("a hub that still needs a rule name is paged through state when none is given; a named rule's refusal is reported", async () => {
  const { page, asked } = hub(100);
  const needsRule = {
    state: page,
    ruleRuns: async () => {
      throw new HubError(400, "缺规则名");
    },
  };
  const found = await readRuns(needsRule, undefined, 50);
  assert.deepEqual(
    found.runs.map((one: any) => one.id),
    ids(49, 30),
  );
  assert.deepEqual(asked, [50]);
  await assert.rejects(readRuns(needsRule, "B", 50), { status: 400 });
});

test("--before starts the list there", async () => {
  const { page, asked } = hub(100);
  const found = await findRuns(page, { before: 50 });
  assert.equal(asked[0], 50);
  assert.deepEqual(
    found.runs.map((one) => one.id),
    ids(49, 30),
  );
});

test("runs still going are left to status, and an old unsettled one the first page adds is listed once, in order", async () => {
  const { page } = hub(130, [run(130, "A", "claimed"), run(129, "A", "queued"), run(5, "B", "unknown")]);
  const found = await findRuns(page, { rule: "B", want: 100 });
  const shown = found.runs.map((one) => one.id);
  assert.deepEqual(shown, [...ids(130, 1).filter((id) => id % 7 === 0), 5]);
  assert.equal(new Set(shown).size, shown.length);
  const all = await findRuns(page, { want: 3 });
  assert.deepEqual(
    all.runs.map((one) => one.id),
    [128, 127, 126],
  );
});

test("each run is one entry with its number, how it ended and its rule; more says how to go on", async () => {
  const { page } = hub(30);
  const text = runsText(await findRuns(page, { rule: "A", want: 2 }), { rule: "A", color: false, columns: 100 });
  assert.match(text, /#30 +做完了 +A\n +第 30 轮的结果/);
  assert.match(text, /#29 +做完了 +A/);
  assert.match(text, /agent-autoloop runs A --before 29/);
  const none = runsText(await findRuns(page, { rule: "C" }), { rule: "C", color: false, columns: 100 });
  assert.match(none, /「C」没有做完的轮次/);
  const bare = runsText(await findRuns(hub(0).page, {}), { color: false, columns: 100 });
  assert.equal(bare, "还没有做完的轮次。");
});

test("a next-page command keeps a rule starting with # as a shell argument", () => {
  const rule = "#周报";
  const found = { state: { now, timezone: "Asia/Shanghai" }, runs: [run(29, rule)], more: 29 };
  const text = runsText(found, { rule, color: false });
  assert.equal(text.split("\n").at(-1), "更早的：agent-autoloop runs '#周报' --before 29");
});

const program = join(import.meta.dirname, "..", "bin", "agent-autoloop.ts");
const dir = mkdtempSync(join(tmpdir(), "agent-autoloop-runs-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a --before that isn't a run number says how to use it instead of asking the hub", async () => {
  for (const before of ["x", "0", "1.5"]) {
    const ran = await promisify(execFile)(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", program, "runs", "--before", before],
      { env: { ...process.env, AGENT_AUTOLOOP_HOME: join(dir, "home") } },
    ).then(
      () => ({ code: 0, stderr: "" }),
      (error) => error as { code: number; stderr: string },
    );
    assert.equal(ran.code, 1);
    assert.match(ran.stderr, /用法：agent-autoloop runs/);
  }
});
