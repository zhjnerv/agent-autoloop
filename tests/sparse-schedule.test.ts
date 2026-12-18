// A leap day on a weekend can be more than eight years away. The clock must not keep waking at the Unix epoch,
// dispatch the same slot twice or reject the original rule on reload. February 30 must still be rejected.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { rows } from "../kernel/evolve.ts";
import { setup } from "./helpers.ts";

const home = setup("sparse-schedule");
const fixture = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES!, "utf8"));
const file = join(home, "rules.json");
process.env.AGENT_AUTOLOOP_RULES = file;
function writeRule(cron: string) {
  const rules = [{ name: "leap", when: { cron }, to: "a3", cwd: "~/x" }];
  writeFileSync(file, JSON.stringify({ ...fixture, timezone: "UTC", rules }));
}

test("weekend leap days advance the deadline across long gaps and survive reload", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T00:00:00Z") });
  writeRule("0 9 29 2 */6");
  const { tick, reloadRules, getView, claimNext, finish } = await import("./hub.ts");
  const first = "2032-02-29T09:00:00.000Z";
  const second = "2048-02-29T09:00:00.000Z";
  const wake = (at: string) => {
    t.mock.timers.setTime(Date.parse(at));
    tick();
    const view = getView();
    return {
      next: view.get("schedules", "leap")!.next_at,
      due: new Date(view.get("due", "cron:leap")!.at).toISOString(),
      events: rows(view, "events").map((event) => event.key),
      runs: rows(view, "runs").length,
    };
  };
  assert.deepEqual(wake("2030-01-01T00:00:00Z"), { next: first, due: first, events: [], runs: 0 });
  const fired = wake(first);
  const job = claimNext("w1", "first")!;
  finish(job.run, job.token, { outcome: "done" });
  const again = wake("2032-02-29T09:01:00Z");
  const reload = reloadRules();
  const waiting = { next: second, due: second, events: [`leap@${first}`], runs: 1 };
  assert.deepEqual({ fired, again, reload }, { fired: waiting, again: waiting, reload: {} });
  assert.deepEqual(wake("2048-02-29T08:59:00Z"), waiting);
  const next = "2060-02-29T09:00:00.000Z";
  assert.deepEqual(wake(second), { next, due: next, events: [`leap@${first}`, `leap@${second}`], runs: 2 });
  writeRule("0 9 30 2 *");
  assert.match(reloadRules().problem!, /永远不会到来/);
});
