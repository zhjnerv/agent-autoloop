// A coalesced answer or a source event named timer.due must not look like a dispensable model check.
// Missing usage, failed attempts and repeated polls of one run must not inflate the estimated savings, and a
// figure nobody reported must be said as unreported instead of printed as a measured zero. A lone recheck is
// one round, so it must not be announced as repeated ones. A run whose history reports no events is an origin
// nobody can name, not one of the other triggers.
// A page of events that comes back full may be missing the trigger, so it cannot be read as the whole history.
// The rounds offered for a later check are a few examples of a group, not the whole group.
import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeupReport, wakeupText, type HistoryRun } from "../cli/wakeups.ts";
import { World } from "../sim/world.ts";

test("two pure rechecks point to their run numbers, without guessing unreported or inconsistent usage", async () => {
  const world = new World();
  try {
    world.call("ingest", "app", { id: "export", type: "one", subject: "export" });
    const records: HistoryRun[] = [];
    for (let n = 0; n < 3; n++) {
      const job = world.call("claimNext", "w1", "claim-" + n);
      world.finish(job.run, {
        outcome: "done",
        later: [{ key: "export", at: new Date(world.now + 60000).toISOString(), about: "检查导出" }],
      });
      records.unshift({
        id: job.run,
        rule: "one",
        events: job.context.events,
        claimedAt: "t",
        finishedAt: "t",
        attempts: 0,
        usage: n === 2 ? { input: 2, cached: 5 } : null,
      });
      world.advance(60000);
    }
    const report = await wakeupReport(
      {
        state: async () => {
          throw Error("unexpected");
        },
        ruleRuns: async () => ({ runs: records, nextBefore: null }),
        why: async () => world.log,
      },
      "one",
      100,
    );
    const checks = report.groups.find((group) => group.cause === "recheck")!;
    assert.deepEqual(checks.examples, [3, 2]);
    assert.deepEqual(checks.uncachedInput, { sum: 0, reported: 0 });
    assert.match(wakeupText(report), /多次到期复查/);
    // The advice is for a run that keeps coming back. One recheck round is not "repeated", so the same
    // wording must stay off the report built from the newest run alone.
    const lone = await wakeupReport(
      {
        state: async () => {
          throw Error("unexpected");
        },
        ruleRuns: async () => ({ runs: records.slice(0, 1), nextBefore: null }),
        why: async () => world.log,
      },
      "one",
      100,
    );
    assert.deepEqual(
      lone.groups.map((group) => [group.cause, group.rounds]),
      [["recheck", 1]],
    );
    assert.doesNotMatch(wakeupText(lone), /多次到期复查/);
  } finally {
    world.view.close();
  }
});

test("a real timer and an answer in the same round remain mixed; earlier rounds keep their own cause", async () => {
  const world = new World();
  try {
    world.call("ingest", "app", { id: "job", type: "one", subject: "export" });
    const first = world.call("claimNext", "w1", "claim");
    world.finish(first.run, {
      outcome: "done",
      session: "s",
      ask: [{ key: "confirm", title: "选一个", text: "确认", options: ["甲", "乙"] }],
      later: [{ key: "check", at: "1970-01-01T00:01:00Z", about: "检查" }],
    });
    world.call("answer", 1, { choice: 1 });
    world.advance(60_000);
    const next = world.call("claimNext", "w1", "next");
    assert.deepEqual(next.context.events.map((e: { type: string }) => e.type).sort(), ["card.answered", "timer.due"]);
    const records = [
      { id: next.run, events: next.context.events },
      { id: first.run, events: [{ type: "one" }] },
    ].map((item) => ({ ...item, rule: "one", attempts: 0, claimedAt: "t", finishedAt: "t", usage: null }));
    const report = await wakeupReport(
      {
        state: async () => {
          throw Error("unexpected state read");
        },
        ruleRuns: async () => ({ runs: records, nextBefore: null }),
        why: async () => world.log,
      },
      "one",
      20,
    );
    assert.deepEqual(report.groups.map((g) => g.cause).sort(), ["mixed", "other"]);
  } finally {
    world.view.close();
  }
});

test("a run whose history reports no events is unknown, not one of the other triggers", async () => {
  // An empty list satisfies "none of them is a timer or an answer" for the wrong reason, so a run with no
  // events recorded is an origin nobody can name. A missing key and an empty list must read the same way.
  const records: HistoryRun[] = [
    { id: 2, rule: "weekly", events: [], attempts: 0, claimedAt: "t", finishedAt: "t", usage: null },
    { id: 1, rule: "weekly", attempts: 0, claimedAt: "t", finishedAt: "t", usage: null },
  ];
  const report = await wakeupReport(
    {
      state: async () => {
        throw Error("unexpected state read");
      },
      ruleRuns: async () => ({ runs: records, nextBefore: null }),
      why: async () => {
        throw Error("unexpected timeline read");
      },
    },
    "weekly",
    10,
  );
  assert.deepEqual(
    report.groups.map((group) => [group.cause, group.rounds]),
    [["unknown", 2]],
  );
  const text = wakeupText(report);
  assert.match(text, /来源未明/);
  assert.doesNotMatch(text, /其他触发/);
});

test("paging attributes failures once per run and distinguishes reported zero from missing usage", async () => {
  const run = (id: number, usage: unknown) => ({
    id,
    rule: "weekly",
    events: [{ type: "export" }],
    attempts: id === 4 ? 2 : 0,
    claimedAt: "t",
    finishedAt: "t",
    usage,
  });
  const cursors: (number | undefined)[] = [];
  const pages = {
    ruleRuns: async (_rule?: string, before?: number) => {
      cursors.push(before);
      return before
        ? { runs: [run(2, { input: 0, output: 0, cached: 0 }), run(1, null)], nextBefore: null }
        : {
            runs: [run(4, { input: 100, cached: 80, output: 5 }), { ...run(3, null), claimedAt: null }],
            nextBefore: 3,
          };
    },
    state: async () => {
      throw Error("unexpected state read");
    },
    why: async () => {
      throw Error("unnecessary timeline read");
    },
  };
  const report = await wakeupReport(pages, "weekly", 3);
  assert.deepEqual(cursors, [undefined, 3]);
  assert.equal(report.hasMore, true);
  assert.equal(report.excluded, 1);
  const [group] = report.groups;
  assert.equal(group.rounds, 2);
  assert.equal(group.withFailures, 1);
  assert.deepEqual(group.uncachedInput, { sum: 20, reported: 2 });
  assert.deepEqual(group.cost, { sum: 0, reported: 0 });
  assert.deepEqual(group.examples, [4, 2]);
  const text = wakeupText(report);
  assert.match(text, /输入 100（2\/2 轮上报）/);
  assert.match(text, /费用 未上报/);
});

test("a stopped retry with its claim cleared still counts as an executed round", async () => {
  const run = {
    id: 1,
    rule: "weekly",
    events: [{ type: "export" }],
    attempts: 1,
    claimedAt: null,
    finishedAt: "t",
    usage: null,
  };
  const owner = {
    ruleRuns: async () => ({ runs: [run], nextBefore: null }),
    state: async () => {
      throw Error("unexpected");
    },
    why: async () => {
      throw Error("unexpected");
    },
  };
  const report = await wakeupReport(owner, "weekly", 1);
  assert.equal(report.excluded, 0);
  assert.equal(report.groups[0].withFailures, 1);
});

test("an external timer.due stays external even when the same fact window contains a different timer", async () => {
  const world = new World();
  try {
    const { rules } = await import("../sim/world.ts");
    const r = structuredClone(rules);
    r.rules[0].when = { source: "app", types: ["timer.due"] };
    world.call("rules", r);
    world.call("ingest", "app", { id: "named-by-source", type: "timer.due", subject: "export" });
    const job = world.call("claimNext", "w1", "claim");
    const record = {
      id: job.run,
      rule: "one",
      events: job.context.events,
      attempts: 0,
      claimedAt: "t",
      finishedAt: "t",
      usage: { input: 10 },
    };
    const result = await wakeupReport(
      {
        state: async () => {
          throw Error("unexpected");
        },
        ruleRuns: async () => ({ runs: [record], nextBefore: null }),
        why: async () => world.log,
      },
      "one",
      1,
    );
    assert.equal(result.groups[0].cause, "other");
    assert.deepEqual(result.groups[0].uncachedInput, { sum: 0, reported: 0 });
  } finally {
    world.view.close();
  }
});

test("a full page of events may hide the trigger, so it is not reported as one of the other triggers", async () => {
  // A run's events come back at most 20 at a time, so a page that arrives full cannot prove the trigger is
  // absent from it. Reading it as the whole history would name an origin the page cannot show. A page that
  // ends short is complete, and there a run with no timer and no answer really is one of the other triggers.
  const world = new World();
  try {
    world.call("ingest", "app", { id: "export", type: "one", subject: "export" });
    const job = world.call("claimNext", "w1", "claim");
    world.finish(job.run, {
      outcome: "done",
      later: [{ key: "export", at: new Date(world.now + 60000).toISOString(), about: "检查导出" }],
    });
    world.advance(60000);
    const next = world.call("claimNext", "w1", "next");
    const page = (count: number) => Array.from({ length: count }, () => ({ type: "one" }));
    const record = (events: { type: string }[]) => ({
      id: next.run,
      rule: "one",
      events,
      attempts: 0,
      claimedAt: "t",
      finishedAt: "t",
      usage: null,
    });
    const owner = (events: { type: string }[], why: () => Promise<any>) => ({
      state: async () => {
        throw Error("unexpected state read");
      },
      ruleRuns: async () => ({ runs: [record(events)], nextBefore: null }),
      why,
    });

    const full = await wakeupReport(
      owner(page(20), async () => world.log),
      "one",
      10,
    );
    assert.deepEqual(
      full.groups.map((group) => [group.cause, group.rounds]),
      [["recheck", 1]],
    );
    assert.match(wakeupText(full), /到期复查/);
    assert.doesNotMatch(wakeupText(full), /其他触发|来源未明/);

    const short = await wakeupReport(
      owner(page(19), async () => {
        throw Error("unexpected timeline read");
      }),
      "one",
      10,
    );
    assert.deepEqual(
      short.groups.map((group) => [group.cause, group.rounds]),
      [["other", 1]],
    );
    assert.match(wakeupText(short), /其他触发/);
    assert.doesNotMatch(wakeupText(short), /来源未明/);
  } finally {
    world.view.close();
  }
});

test("a group offers a few rounds to check, not every one of them", async () => {
  // The run numbers on that line are the reader's way into why. A group of many rounds still names a few of
  // them; printing the whole group turns one line of the report into the entire history.
  const run = (id: number) => ({
    id,
    rule: "weekly",
    events: [{ type: "export" }],
    attempts: 0,
    claimedAt: "t",
    finishedAt: "t",
    usage: { input: 10 },
  });
  const report = await wakeupReport(
    {
      ruleRuns: async () => ({ runs: [run(4), run(3), run(2), run(1)], nextBefore: null }),
      state: async () => {
        throw Error("unexpected state read");
      },
      why: async () => {
        throw Error("unexpected timeline read");
      },
    },
    "weekly",
    10,
  );
  const [group] = report.groups;
  assert.equal(group.cause, "other");
  assert.equal(group.rounds, 4);
  assert.deepEqual(group.examples, [4, 3, 2]);
  const text = wakeupText(report);
  assert.match(text, /核对轮次：#4、#3、#2/);
  assert.doesNotMatch(text, /#1/);
});
