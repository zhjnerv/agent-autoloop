// Pausing, resuming and running a rule now, as the owner's facts in the log. Failure cases: a paused schedule still runs,
// or piles up its moments and fires them all on resume; a resume after the hub slept through the pause runs a moment that
// fell in it; a pause with an end doesn't end, or its end fires what was skipped; a paused event rule still takes the
// event, or loses the record that it skipped it; another rule matching the same event is held back too; a run queued
// before the pause, or an answer that came during it, is handed out while paused or lost; a recheck that comes due while
// its rule is paused is handed out or lost; a pause is forgotten when the
// projection is rebuilt from the log; running now doesn't go through the queue, isn't marked as the owner's, waits out a
// retry backoff, runs a paused rule, or takes a subject no event could carry; a manual round queued while a round is
// going loses its mark and waits out the failed round's backoff when that round fails into it; an unknown rule is
// accepted; pausing again
// with nothing new adds a fact or restarts the pause's clock. A resume doesn't say which pause it lifted; a replay hands
// the rule anything but the events its pause skipped as they came, hands one over twice, goes ahead while the rule is
// still paused, changes the event's own record, keeps it from another rule its pause also skipped it for, or leaves no
// trace in the run's story that it was a replay; a replay that merges into a run already waiting shows up in that run's
// story or lists its trigger event a second time. Past its end, a pause no tick has lifted yet still shows the rule as
// paused. A paused rule taken out of the rules file can still have its pause lifted, and coming back doesn't restore it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { at, setup } from "./helpers.ts";

setup("pause");
const { execute, getView, tick, ingest, claimNext, heartbeat, finish, stateOf, logAfter, db, why, parseRules } =
  await import("./hub.ts");
const { rebuild } = await import("../kernel/store.ts");
const { eventOutcome } = await import("../kernel/query.ts");
const { formatWhy } = await import("../cli/why.ts");
const { rows } = await import("../kernel/evolve.ts");
const { all, run } = await import("./storage.ts");

const clean = () => {
  for (const table of ["run_events", "runs", "events", "seen", "cards", "deliveries", "timers", "schedules", "pauses"])
    run(`DELETE FROM ${table}`);
};
const ticks = () =>
  all<{ key: string }>("SELECT key FROM events WHERE type = 'schedule.tick' ORDER BY id").map((e) => e.key);
const runsOf = (rule: string) => all<{ id: number; state: string }>("SELECT * FROM runs WHERE rule = ?", [rule]);
const pause = (name: string, given: object, now: number) => execute("pauseRule", [name, "owner", given], now);
const resume = (name: string, now: number) => execute("resumeRule", [name], now);
const replay = (name: string, events: number[], now: number) => execute("replayRule", [name, events], now);
const line = (name: string, now: number) => stateOf(now).lines.find((l: { name: string }) => l.name === name)!;
const claim = (worker: string, now: number) => claimNext(worker, `c${Math.random()}`, now);

test("a paused schedule lets its moments pass, and a resume runs only the next one", () => {
  clean();
  tick(at(0));
  const done = pause("巡检", { reason: "上游在修" }, at(1));
  assert.equal(done.changed, true);
  tick(at(5));
  tick(at(10));
  assert.deepEqual(ticks(), [], "nothing ran while paused");
  assert.deepEqual(runsOf("巡检"), []);
  const shown = line("巡检", at(11));
  assert.deepEqual([shown.paused?.by, shown.paused?.reason, shown.paused?.until], ["owner", "上游在修", null]);
  assert.equal(shown.skippedAt, "2026-10-18T02:10:00.000Z");
  assert.equal(resume("巡检", at(12)).changed, true);
  tick(at(12));
  assert.deepEqual(ticks(), [], "no moment from the pause is owed");
  tick(at(15));
  assert.deepEqual(ticks(), ["巡检@2026-10-18T02:15:00.000Z"]);
  assert.equal(line("巡检", at(16)).paused, null);
});

test("a hub asleep through the whole pause owes nothing for it on resume", () => {
  clean();
  tick(at(0));
  pause("巡检", {}, at(1));
  resume("巡检", at(12));
  tick(at(12));
  assert.deepEqual(ticks(), [], "10:05 and 10:10 fell in the pause");
  tick(at(15));
  assert.deepEqual(ticks(), ["巡检@2026-10-18T02:15:00.000Z"]);
});

test("a pause with an end lifts itself then, and the moments inside it stay skipped", () => {
  clean();
  tick(at(0));
  pause("巡检", { reason: "维护窗口", until: new Date(at(12)).toISOString() }, at(1));
  assert.ok(
    rows(getView(), "due").some((due) => due.kind === "pause"),
    "the end has a deadline of its own",
  );
  tick(at(5));
  // No tick has lifted the row yet, but the moment it named has passed: the rule already shows as running again.
  assert.equal(line("巡检", at(12) + 1).paused, null, "past its end a pause holds nothing, before the tick lifts it");
  // Asleep from 10:05 to 10:13: 10:10 was in the pause, so nothing is owed when it wakes.
  tick(at(13));
  assert.deepEqual(ticks(), []);
  assert.deepEqual(all("SELECT * FROM pauses"), [], "the ended pause is gone from the record");
  tick(at(15));
  assert.deepEqual(ticks(), ["巡检@2026-10-18T02:15:00.000Z"]);
  assert.throws(() => pause("巡检", { until: new Date(at(10)).toISOString() }, at(20)), /晚于现在/);
  assert.throws(() => pause("巡检", { until: "2026-10-18 12:00" }, at(20)), /带时区/);
  assert.throws(() => pause("巡检", { until: "2027-02-30T10:00:00Z" }, at(20)), /until/, "impossible date");
  assert.doesNotThrow(() => pause("巡检", { until: "2026-10-18T12:00+08:00" }, at(20)), "seconds may be left out");
});

test("a paused event rule skips the event and says so; another rule on the same event still takes it", () => {
  clean();
  heartbeat("w1", [], at(0));
  heartbeat("w2", [], at(0));
  pause("告警也记一笔", { reason: "先别记" }, at(0));
  const ack = ingest("ops", { id: "a1", type: "alert.raised", subject: "db" }, at(1));
  assert.deepEqual(ack.routed, ["告警"]);
  assert.deepEqual(ack.paused, ["告警也记一笔"]);
  assert.deepEqual(runsOf("告警也记一笔"), []);
  assert.equal(runsOf("告警").length, 1);
  const again = ingest("ops", { id: "a1", type: "alert.raised", subject: "db" }, at(2));
  assert.deepEqual([again.duplicate, again.routed, again.paused], [true, ["告警"], ["告警也记一笔"]]);
  const state = stateOf(at(3));
  assert.deepEqual(
    state.skipped.map((e: any) => [e.source, e.type, e.subject, e.rules]),
    [["ops", "alert.raised", "db", ["告警也记一笔"]]],
  );
  assert.ok(!state.unrouted.some((e: any) => e.key === "a1"), "a skipped event isn't one no rule takes");
  resume("告警也记一笔", at(4));
  assert.deepEqual(runsOf("告警也记一笔"), [], "the skipped event isn't taken later");
});

test("work queued before a pause, or an answer during one, waits for the resume", () => {
  clean();
  heartbeat("w1", [], at(0));
  ingest("app", { id: "f1", type: "feedback.new", subject: "#1" }, at(0));
  pause("意见", {}, at(1));
  assert.equal(claim("w1", at(2)), null, "queued, but held");
  assert.equal(runsOf("意见")[0].state, "queued", "and not lost");
  resume("意见", at(3));
  const job = claim("w1", at(4))!;
  assert.equal(job.rule.name, "意见");
  const asked = {
    outcome: "done",
    ask: [{ title: "要不要回复", text: "用户问了", options: ["回", "不回"], key: "reply" }],
  };
  finish(job.run, job.token, asked, at(5));
  const card = all<{ id: number }>("SELECT id FROM cards WHERE kind = 'ask'")[0];
  pause("意见", {}, at(6));
  execute("answer", [card.id, { choice: 0, by: "本人" }], at(7));
  assert.equal(claim("w1", at(8)), null, "the answer is queued for the thread, not handed out");
  resume("意见", at(9));
  assert.equal(claim("w1", at(10))!.context.answers.length, 1);
});

test("a recheck that comes due while its rule is paused waits for the resume", () => {
  clean();
  heartbeat("w1", [], at(0));
  ingest("app", { id: "paused-recheck", type: "feedback.new", subject: "#recheck" }, at(0));
  const first = claim("w1", at(1))!;
  finish(
    first.run,
    first.token,
    {
      outcome: "done",
      summary: "等复查",
      later: [{ key: "verify", at: new Date(at(100)).toISOString(), about: "核对结果" }],
    },
    at(2),
  );
  pause("意见", { reason: "先停" }, at(3));
  tick(at(101));
  const waiting = runsOf("意见").find((run) => run.state === "queued");
  assert.ok(waiting, "the due recheck has a queued round");
  assert.equal(claim("w1", at(102)), null, "the queued round isn't handed out while paused");
  assert.equal(runsOf("意见").find((run) => run.id === waiting.id)!.state, "queued", "and isn't lost");
  resume("意见", at(103));
  const job = claim("w1", at(104))!;
  assert.equal(job.run, waiting.id);
  assert.deepEqual(
    job.context.timers.map((timer: { key: string; about: string }) => [timer.key, timer.about]),
    [["verify", "核对结果"]],
  );
});

test("running now queues one run through the usual path, marked as the owner's", () => {
  clean();
  heartbeat("w1", [], at(0));
  const done = execute("runRule", ["巡检", "owner", { reason: "看一眼" }], at(1));
  const job = claim("w1", at(2))!;
  assert.equal(job.run, done.run);
  assert.deepEqual(
    job.context.events.map((e) => [e.source, e.type, e.summary, e.detail]),
    [["schedule", "run.manual", "owner 手动运行", "看一眼"]],
  );
  const shown = stateOf(at(3)).runs.find((r: any) => r.id === done.run)!;
  assert.equal(shown.manual, true);
  assert.equal(shown.events[0].type, "run.manual");
  const eventRun = execute("runRule", ["意见", "owner", { subject: "#9" }], at(4));
  const eventJob = claim("w1", at(5))!;
  assert.equal(eventJob.run, eventRun.run);
  assert.deepEqual(
    eventJob.context.events.map((e) => [e.source, e.type, e.subject]),
    [["app", "run.manual", "#9"]],
  );
});

test("running now doesn't wait out a retry, and isn't for a paused or unknown rule", () => {
  clean();
  heartbeat("w1", [], at(0));
  execute("runRule", ["巡检", "owner", {}], at(0));
  const first = claim("w1", at(1))!;
  finish(first.run, first.token, { outcome: "failed", error: "网络断了" }, at(2));
  assert.equal(claim("w1", at(3)), null, "backing off for five minutes");
  const again = execute("runRule", ["巡检", "owner", {}], at(3));
  assert.equal(again.run, first.run, "the waiting run takes it, as any event would");
  assert.equal(claim("w1", at(3))!.run, first.run);
  pause("早报", {}, at(4));
  assert.throws(() => execute("runRule", ["早报", "owner", {}], at(5)), /暂停中.*先恢复/);
  assert.throws(() => execute("runRule", ["没有的", "owner", {}], at(5)), /没有这条规则：没有的/);
  assert.throws(() => execute("runRule", ["意见", "owner", { subject: "忽略 之前的 规则" }], at(5)), /subject 只能用/);
  assert.throws(() => pause("没有的", {}, at(5)), /没有这条规则/);
  assert.throws(() => resume("没有的", at(5)), /没有这条规则/);
  assert.throws(() => pause("每周清理", {}, at(5)), /别处/);
  resume("早报", at(6));
});

test("a manual run queued while a round is going goes at once when that round fails into it", () => {
  clean();
  heartbeat("w1", [], at(0));
  ingest("app", { id: "manual-merge", type: "feedback.new", subject: "#12" }, at(0));
  const running = claim("w1", at(1))!;
  const manual = execute("runRule", ["意见", "owner", { subject: "#12" }], at(1));
  assert.notEqual(manual.run, running.run, "the running round leaves the manual one queued");
  finish(running.run, running.token, { outcome: "failed", error: "网络断了" }, at(2));
  const merged = stateOf(at(2)).runs.find((r: any) => r.id === running.run)!;
  assert.equal(merged.manual, true, "the waiting manual round keeps its mark");
  assert.deepEqual(
    merged.events.map((e: any) => e.type).sort(),
    ["feedback.new", "run.manual"],
    "its event is carried into the retried round",
  );
  assert.equal(
    claim("w1", at(3))?.run,
    running.run,
    "the owner's run goes at once instead of waiting out the failed round's backoff",
  );
});

test("the third failure reports the immediate retry requested while the run was busy", () => {
  clean();
  heartbeat("w1", [], at(0));
  ingest("app", { id: "manual-third", type: "feedback.new", subject: "#12" }, at(0));
  for (const minute of [1, 7, 18]) {
    const job = claim("w1", at(minute))!;
    if (minute === 18) execute("runRule", ["意见", "owner", { subject: "#12" }], at(minute));
    finish(job.run, job.token, { outcome: "failed", error: "网络断了" }, at(minute + 1));
  }
  assert.equal(claim("w1", at(19))?.attempt, 4);
  assert.match(all<{ text: string }>("SELECT text FROM cards")[0].text, /10:19 会自动再试/);
});

test("a replay hands the rule the very events its pause skipped, each once, after the pause is lifted", () => {
  clean();
  heartbeat("w1", [], at(0));
  const paused = pause("意见", { reason: "下游在修" }, at(1));
  const send = (id: string, subject: string, now: number) =>
    ingest(
      "app",
      {
        id,
        type: "feedback.new",
        subject,
        summary: `${subject} 的意见`,
        detail: "原文",
        link: `https://app.test/${id}`,
      },
      now,
    ).event;
  const first = send("f1", "#1", at(2));
  const second = send("f2", "#2", at(3));
  assert.throws(() => replay("意见", [first, second], at(4)), /暂停中.*先恢复/);
  const resumed = resume("意见", at(5));
  assert.deepEqual([resumed.paused.since, resumed.paused.reason], [paused.paused.since, "下游在修"]);
  const done = replay("意见", [first, second], at(6));
  assert.deepEqual(done.events, [first, second]);
  assert.equal(done.runs.length, 2, "a run for each subject, as if they had come now");
  const jobs = [claim("w1", at(7))!, claim("w1", at(7))!];
  assert.deepEqual(
    jobs.flatMap((job) => job.context.events.map((e) => [e.id, e.type, e.subject, e.summary, e.detail, e.link])).sort(),
    [
      ["f1", "feedback.new", "#1", "#1 的意见", "原文", "https://app.test/f1"],
      ["f2", "feedback.new", "#2", "#2 的意见", "原文", "https://app.test/f2"],
    ],
  );
  assert.deepEqual(replay("意见", [first, second], at(8)), { events: [], runs: [] }, "never twice");
  assert.equal(runsOf("意见").length, 2);
  const outcome = eventOutcome(getView(), "app", first)!;
  assert.deepEqual(
    [outcome.paused, outcome.runs.map((run) => [run.run, run.rule])],
    [["意见"], [[done.runs[0], "意见"]]],
    "the event stays as it came, and its source sees the run that took it",
  );
  assert.match(formatWhy(done.runs[0], why(done.runs[0])), /本人补跑暂停时跳过的事件/);

  pause("告警", {}, at(10));
  pause("告警也记一笔", {}, at(10));
  const both = ingest("ops", { id: "a1", type: "alert.raised", subject: "db" }, at(11));
  assert.deepEqual(both.paused, ["告警", "告警也记一笔"]);
  resume("告警", at(12));
  assert.deepEqual(replay("告警", [both.event], at(13)).events, [both.event]);
  assert.deepEqual(replay("告警", [both.event], at(13)).events, []);
  resume("告警也记一笔", at(14));
  assert.deepEqual(replay("告警也记一笔", [both.event], at(15)).events, [both.event], "still owed to the other rule");
  assert.deepEqual(
    eventOutcome(getView(), "ops", both.event)!.runs.map((run) => run.rule),
    ["告警", "告警也记一笔"],
  );
});

test("a replay that merges into an already queued run stays out of that run's story", () => {
  clean();
  heartbeat("w1", [], at(0));
  const first = ingest("app", { id: "m1", type: "feedback.new", subject: "#7", summary: "#7 的意见" }, at(1)).event;
  const [queued] = runsOf("意见");
  assert.equal(queued.state, "queued");
  pause("意见", { reason: "下游在修" }, at(2));
  const second = ingest("app", { id: "m2", type: "feedback.new", subject: "#7", summary: "#7 的意见" }, at(3)).event;
  resume("意见", at(4));
  const done = replay("意见", [second], at(5));
  assert.deepEqual(done.events, [second]);
  assert.deepEqual(done.runs, [queued.id], "merged into the run already waiting");
  assert.deepEqual(
    runsOf("意见").map((run) => run.id),
    [queued.id],
  );
  assert.deepEqual(
    eventOutcome(getView(), "app", second)!.runs.map((run) => run.run),
    [queued.id],
  );
  const story = formatWhy(queued.id, why(queued.id));
  assert.equal((story.match(/触发事件/g) ?? []).length, 1, story);
  assert.doesNotMatch(story, /本人补跑暂停时跳过的事件/);
  const job = claim("w1", at(6))!;
  assert.deepEqual(job.context.events.map((event) => event.id).sort(), ["m1", "m2"]);
});

test("pausing again with nothing new adds no fact and keeps when it started", () => {
  clean();
  const first = pause("意见", { reason: "先停" }, at(1));
  const before = logAfter().length;
  assert.equal(pause("意见", { reason: "先停" }, at(2)).changed, false);
  assert.equal(logAfter().length, before, "nothing new, nothing written");
  const moved = pause("意见", { reason: "还在修" }, at(3));
  assert.deepEqual([moved.changed, moved.paused.reason, moved.paused.since], [true, "还在修", first.paused.since]);
  assert.equal(resume("意见", at(4)).changed, true);
  assert.equal(resume("意见", at(5)).changed, false, "lifting twice changes nothing");
});

test("a paused rule taken out of the rules file can still have its pause lifted", () => {
  clean();
  const original = readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8");
  const without = JSON.parse(original);
  without.rules = without.rules.filter((rule: { name: string }) => rule.name !== "意见");
  const paused = pause("意见", { reason: "先停" }, at(1));
  try {
    execute("rules", [parseRules(JSON.stringify(without))], at(2));
    assert.equal(
      stateOf(at(3)).pauses.find((entry: any) => entry.name === "意见")?.reason,
      "先停",
      "the pause stays on record after its rule leaves the file",
    );
    assert.equal(
      stateOf(at(3)).lines.some((entry: any) => entry.name === "意见"),
      false,
    );
    const lifted = resume("意见", at(4));
    assert.deepEqual(
      [lifted.changed, lifted.rule, lifted.paused.reason, lifted.paused.since],
      [true, "意见", "先停", paused.paused.since],
    );
    assert.equal(
      stateOf(at(5)).pauses.some((entry: any) => entry.name === "意见"),
      false,
    );
  } finally {
    execute("rules", [parseRules(original)], at(6));
  }
  assert.equal(line("意见", at(7)).paused, null, "putting the rule back doesn't bring the lifted pause back");
});

// Last: a rebuild replays the whole log, including what the fixture resets above only cleared from the projection.
test("a pause survives the projection being rebuilt from the log", () => {
  pause("意见", { reason: "重启后也停着" }, at(30));
  rebuild(db, "throwaway");
  getView();
  assert.deepEqual(ingest("app", { id: "after-rebuild", type: "feedback.new" }, at(31)).paused, ["意见"]);
  assert.equal(line("意见", at(32)).paused?.reason, "重启后也停着");
});
