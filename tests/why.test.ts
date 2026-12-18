// Failure modes: why dumps rules or JSON by default; related runs/events leak into the timeline; a question loses its
// answer (however it was given — one of the offered options, or a sentence typed instead) or its continuation; receipt
// actions disappear or a child inherits its parent's receipt and a bogus retry;
// retry uses the wrong rules version; --json changes the raw facts;
// local time is replaced by UTC or a year, columns drift; a provisional session link is presented after the agent has supplied its real session; a look-again that came due and ran is shown as cancelled; a stop nobody saw finish is shown as stopped; a run stopped while waiting shows its last failure as why it ended; a receipt the hub refused part of is told as if all of it took effect.
import assert from "node:assert/strict";
import { rows } from "../kernel/evolve.ts";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, test } from "node:test";
import { setup } from "./helpers.ts";
const home = setup("why");
const rulesFile = join(home, "rules.json");
const rulesSaying = (prompt: string) =>
  JSON.stringify({
    sources: { shop: { name: "商店" } },
    agents: { helper: { name: "助手", worker: "mac-mini", use: "command", command: ["true"] } },
    channels: {},
    rules: [
      {
        name: "处理订单",
        when: { source: "shop", types: ["order.created"] },
        to: "helper",
        cwd: "/tmp",
        parallel: 2,
        prompt,
        emits: { source: "shop", types: ["order.done"] },
      },
    ],
  });
writeFileSync(rulesFile, rulesSaying("private-rule-instructions"));
process.env.AGENT_AUTOLOOP_RULES = rulesFile;
const hub = await import("./hub.ts");
const { serve } = await import("../host/http.ts");
const server = serve(0);
await once(server, "listening");
after(() => {
  server.closeAllConnections();
  server.close();
  if (hub.db.isOpen) hub.db.close();
});
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({ url: `http://127.0.0.1:${(server.address() as any).port}`, owner: hub.addKey("owner", "reader") }),
);
const cli = async (...args: string[]) =>
  (
    await promisify(execFile)(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../bin/agent-autoloop.ts"), ...args],
      { env: { ...process.env, TZ: "Asia/Taipei" } },
    )
  ).stdout;
const start = Date.parse("2026-11-03T00:00:00Z");

test("why prints the real event, rules version, worker, session, receipt, answer and continuation as a timeline", async () => {
  hub.ingest("shop", { id: "order-42", type: "order.created", subject: "order-42" }, start + 1000);
  const job = hub.claimNext("mac-mini", "first", start + 2000)!;
  hub.started(job.run, job.token, { session: "pending", link: "https://example.com/sessions/pending" }, start + 2500);
  hub.started(job.run, job.token, { session: "example", link: "https://example.com/sessions/example" }, start + 3000);
  hub.finish(
    job.run,
    job.token,
    {
      outcome: "done",
      summary: "等你选择发货方式",
      ask: [{ title: "怎么发货？", text: "两种方式都能送达。", options: ["快递", "自提"], key: "shipping" }],
      notice: [{ title: "订单已核对", text: "库存充足" }],
      later: [{ key: "stock", at: "2026-11-04T00:00:00Z", about: "核对库存" }],
      events: [
        { id: "checked-42", type: "order.done", subject: "order-42" },
        // The rule never says it may send this type, so the hub records nothing and reports it as rejected.
        { id: "refunded-42", type: "order.refunded" },
      ],
    },
    start + 4000,
  );
  const card = rows(hub.getView(), "cards").find((c) => c.run_id === job.run && c.kind === "ask")!;
  hub.answer(card.id, { choice: 1, by: "本人" }, start + 5000);
  const continued = hub.claimNext("mac-mini", "second", start + 6000)!;
  const output = await cli("why", String(job.run));
  // Finish the round this answer wakes before asserting: an assertion that throws first would strand it, and the rule's
  // parallel limit would then hold up every test after this one.
  hub.finish(continued.run, continued.token, { outcome: "done", summary: "已安排自提" }, start + 7000);
  for (const words of [
    "11-03 08:00:01",
    "shop",
    "order.created",
    "order-42",
    "规则版本",
    "mac-mini",
    "开始",
    "结束",
    "https://example.com/sessions/example",
    "等你选择发货方式",
    "怎么发货？",
    "本人回答「怎么发货？」：自提",
    "本人",
    "订单已核对",
    "核对库存",
    "order.done",
    "未执行：规则「处理订单」没有写可以发 order.refunded",
    `回答后继续：第 ${continued.run} 轮`,
  ])
    assert.ok(output.includes(words), words + "\n" + output);
  assert.ok(!output.includes("private-rule-instructions"));
  assert.ok(!output.includes('"changes"'));
  assert.ok(!output.trim().startsWith("["));
  assert.ok(!output.includes("https://example.com/sessions/pending"));
  assert.deepEqual(JSON.parse(await cli("why", String(job.run), "--json")), hub.why(job.run));
});
test("why marks an emitted event that the hop circuit breaker recorded without dispatching", async () => {
  const at = Date.parse("2026-11-03T01:00:00Z");
  hub.ingest("shop", { id: "deep-order", type: "order.created", subject: "deep-order", hops: 8 }, at);
  const job = hub.claimNext("mac-mini", "deep", at + 1000)!;
  hub.finish(
    job.run,
    job.token,
    { outcome: "done", summary: "交下一步", events: [{ id: "deep-next", type: "order.done", subject: "deep-next" }] },
    at + 2000,
  );
  const output = await cli("why", String(job.run));
  assert.match(output, /发出事件：.*order\.done.*deep-next.*超过 8 层，没有派发/);
});
test("why retains failed attempts and uses each attempt's rules version without printing the rules", async () => {
  hub.ingest("shop", { id: "retry", type: "order.created", subject: "retry" }, start + 10000);
  const first = hub.claimNext("mac-mini", "retry-1", start + 11000)!;
  hub.finish(first.run, first.token, { outcome: "failed", error: "连接断开" }, start + 12000);
  const before = hub.getView().get("config", "rules")!.version;
  writeFileSync(rulesFile, rulesSaying("changed-private-instructions"));
  hub.reloadRules();
  const afterVersion = hub.getView().get("config", "rules")!.version;
  hub.claimNext("mac-mini", "retry-2", start + 312000);
  const output = await cli("why", String(first.run));
  assert.ok(output.includes("连接断开"));
  assert.ok(output.includes(`规则版本 #${before}`));
  assert.ok(output.includes(`规则版本 #${afterVersion}`));
  assert.ok(!output.includes("private-instructions"));
});
test("why does not show a look-again that came due and ran as cancelled", async () => {
  const due = Date.parse("2026-11-05T00:00:00Z");
  hub.ingest("shop", { id: "order-77", type: "order.created", subject: "order-77" }, due - 60000);
  const first = hub.claimNext("mac-mini", "look-1", due - 59000)!;
  const later = [{ key: "recheck", at: new Date(due).toISOString(), about: "再看一眼库存" }];
  hub.finish(first.run, first.token, { outcome: "done", later }, due - 58000);
  hub.tick(due);
  let job = hub.claimNext("mac-mini", "look-2", due + 1000)!;
  while (!job.context.timers.length) {
    hub.finish(job.run, job.token, { outcome: "done" }, due + 1500);
    job = hub.claimNext("mac-mini", "look-3", due + 1600)!;
  }
  hub.finish(job.run, job.token, { outcome: "done", summary: "看过了" }, due + 2000);
  const output = await cli("why", String(job.run));
  assert.ok(output.includes("看过了"), output);
  assert.ok(!output.includes("取消复查"), output);
});
test("why shows the worker's reason for a stop nobody saw finish, not that it stopped", async () => {
  const at = Date.parse("2026-11-06T00:00:00Z");
  hub.ingest("shop", { id: "order-88", type: "order.created", subject: "order-88" }, at);
  const job = hub.claimNext("mac-mini", "unseen-1", at + 1000)!;
  hub.cancel(job.run, at + 2000);
  const unseen = "停止信号发出后没能确认进程组已结束：这一轮按没跑成记，不再重试，进程可能还在。";
  hub.finish(job.run, job.token, { outcome: "failed", error: unseen }, at + 3000);
  const output = await cli("why", String(job.run));
  assert.ok(output.includes("没能确认进程组已结束"), output);
  assert.ok(!output.includes("结束：已停止"), output);
});
test("why says a run stopped while waiting to try again was stopped, not why it last failed", async () => {
  const at = Date.parse("2026-11-07T00:00:00Z");
  hub.ingest("shop", { id: "order-99", type: "order.created", subject: "order-99" }, at);
  const job = hub.claimNext("mac-mini", "waiting-1", at + 1000)!;
  hub.finish(job.run, job.token, { outcome: "failed", error: "连接断开" }, at + 2000);
  hub.cancel(job.run, at + 3000);
  const output = await cli("why", String(job.run));
  assert.ok(output.includes("结束：已停止"), output);
});
test("why shows an answer typed as its own sentence, not the option index it left empty", async () => {
  const at = Date.parse("2026-11-08T00:00:00Z");
  hub.ingest("shop", { id: "order-55", type: "order.created", subject: "order-55" }, at);
  const job = hub.claimNext("mac-mini", "typed-1", at + 1000)!;
  hub.finish(
    job.run,
    job.token,
    {
      outcome: "done",
      ask: [{ title: "怎么处理？", text: "选一个，或者自己写一句。", options: ["直接删", "先备份"], key: "how" }],
    },
    at + 2000,
  );
  const card = rows(hub.getView(), "cards").find((c) => c.run_id === job.run && c.kind === "ask")!;
  hub.answer(card.id, { text: "先备份再删", by: "本人" }, at + 3000);
  const output = await cli("why", String(job.run));
  // Finish the round this answer wakes before asserting: an assertion that throws first would strand it, and the rule's
  // parallel limit would then hold up every test after this one.
  const woken = hub.claimNext("mac-mini", "typed-2", at + 4000)!;
  hub.finish(woken.run, woken.token, { outcome: "done", summary: "已处理" }, at + 5000);
  assert.ok(output.includes("本人回答「怎么处理？」：先备份再删"), output);
  assert.ok(!output.includes("undefined"), output);
});
test("why keeps another run's question text and options out of a run's timeline", async () => {
  const at = Date.parse("2026-11-09T00:00:00Z");
  hub.ingest("shop", { id: "order-66", type: "order.created", subject: "order-66" }, at);
  const first = hub.claimNext("mac-mini", "thread-1", at + 1000)!;
  hub.finish(
    first.run,
    first.token,
    {
      outcome: "done",
      ask: [
        { title: "选哪家仓库？", text: "两家都是同一个供应商的直接仓。", options: ["东仓", "西仓"], key: "warehouse" },
      ],
    },
    at + 2000,
  );
  const card = rows(hub.getView(), "cards").find((c) => c.run_id === first.run && c.kind === "ask")!;
  hub.answer(card.id, { choice: 0, by: "本人" }, at + 3000);
  const second = hub.claimNext("mac-mini", "thread-2", at + 4000)!;
  hub.finish(second.run, second.token, { outcome: "done", summary: "从东仓发货" }, at + 5000);
  const own = await cli("why", String(first.run));
  const next = await cli("why", String(second.run));
  assert.ok(own.includes("选哪家仓库？"), own);
  assert.ok(own.includes("两家都是同一个供应商的直接仓。"), own);
  assert.ok(own.includes("选项：东仓 / 西仓"), own);
  // The answer that woke this run is told, but the question the other run asked is not this run's story.
  assert.ok(next.includes("本人回答「选哪家仓库？」：东仓"), next);
  assert.ok(!next.includes("两家都是同一个供应商的直接仓。"), next);
  assert.ok(!next.includes("选项："), next);
});
test("why keeps a parent's receipt out of the run triggered by its event", async () => {
  const rules = JSON.parse(rulesSaying("处理订单"));
  rules.rules[0].emits.types.push("order.audit");
  rules.rules.push({
    name: "安排发货",
    when: { source: "shop", types: ["order.done"] },
    to: "helper",
    cwd: "/tmp",
    prompt: "安排发货",
  });
  writeFileSync(rulesFile, JSON.stringify(rules));
  hub.reloadRules();
  const at = Date.parse("2026-11-10T00:00:00Z");
  hub.ingest("shop", { id: "stock", type: "order.created", subject: "order-101" }, at);
  const first = hub.claimNext("mac-mini", "stock", at + 1000)!;
  hub.finish(first.run, first.token, { outcome: "done", notice: [{ title: "缺货", text: "等待补货" }] }, at + 2000);
  hub.ingest("shop", { id: "restocked", type: "order.created", subject: "order-101" }, at + 3000);
  const parent = hub.claimNext("mac-mini", "parent", at + 4000)!;
  hub.finish(
    parent.run,
    parent.token,
    {
      outcome: "done",
      resolve: [{ card: parent.context.open.find((card) => card.title === "缺货")!.card, reason: "已补货" }],
      later: [{ key: "stock", at: "2026-11-11T00:00:00Z", about: "PARENT-CHECK" }],
      events: [
        { id: "done-101", type: "order.done", subject: "order-101" },
        { id: "audit-101", type: "order.audit", subject: "audit-101" },
      ],
    },
    at + 5000,
  );
  const queuedRun = rows(hub.getView(), "runs", { rule: "安排发货", state: "queued" })[0]!;
  const queued = await cli("why", String(queuedRun.id));
  const child = hub.claimNext("mac-mini", "child", at + 6000)!;
  const claimed = await cli("why", String(child.run));
  hub.finish(child.run, child.token, { outcome: "failed", error: "发货超时" }, at + 7000);
  const retry = hub.claimNext("mac-mini", "child-retry", at + 307000)!;
  hub.finish(retry.run, retry.token, { outcome: "done", summary: "已发货" }, at + 308000);

  const own = await cli("why", String(parent.run));
  assert.match(own, /安排复查：PARENT-CHECK/);
  assert.match(own, /发出事件：.*order\.done.*order-101/);
  assert.match(own, /发出事件：.*order\.audit.*audit-101/);
  assert.match(own, /结案：缺货；已补货/);
  for (const beforeFinish of [queued, claimed]) {
    assert.match(beforeFinish, /触发事件：.*order\.done.*order-101/);
    assert.doesNotMatch(beforeFinish, /本次未完成|安排复查|PARENT-CHECK|发出事件|order\.audit|结案|缺货/);
  }
  const finished = await cli("why", String(child.run));
  assert.match(finished, /本次未完成：发货超时；重试时间/);
  assert.match(finished, /结束：已发货/);
});
