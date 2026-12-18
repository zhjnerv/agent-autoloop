// A full first repository hides every later one, round after round; a repository that can't be read takes the others
// with it; dispatching changes the ids, types or order of a single repository's poll.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { rows } from "../kernel/evolve.ts";
import { rules, World } from "../sim/world.ts";
import { readMessage, resultFrom } from "../worker/contract.ts";
import { setup } from "./helpers.ts";

const home = setup("delivery-poll");
const poll = join(import.meta.dirname, "../plugins/delivery/poll.ts");
// Run the real CLI in a fresh process each time. Replace only gh, including on Windows where a shell
// script on PATH doesn't work for execFile.
const fake = join(home, "gh.cjs");
writeFileSync(
  fake,
  `const sizes = JSON.parse(process.env.REPOSITORIES);
require("node:child_process").execFile = (program, [verb, endpoint], options, done) => {
  if (program !== "gh" || verb !== "api") throw new Error(program);
  const [, owner, name, query, number] = endpoint.split("/");
  const count = sizes[owner + "/" + name];
  if (count === undefined || count < 0) throw new Error(endpoint);
  const data = number
    ? [{ event: "labeled", label: { name: "ask-owner" }, id: 1000 + Number(number) }]
    : query.includes("labels=ask-owner")
      ? Array.from({ length: count }, (_, i) => ({ state: "open", number: i + 1 }))
      : [];
  done(null, JSON.stringify(data), "");
  return {};
};
require("node:module").syncBuiltinESMExports();`,
);

function run(sizes: Record<string, number>, { dispatch = true, warning = /^$/ } = {}) {
  const args = ["--require", fake, poll, ...(dispatch ? ["--dispatch"] : []), ...Object.keys(sizes)];
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], {
    encoding: "utf8",
    env: { PATH: "", AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_GH_CACHE: "", REPOSITORIES: JSON.stringify(sizes) },
  });
  assert.equal(status, 0, stderr);
  assert.match(stderr, warning);
  const { result, problem } = resultFrom(readMessage(stdout), {});
  assert.equal(problem, undefined);
  assert.ok(result.events && result.events.length <= 100);
  return { ...result, events: result.events };
}

for (const count of [99, 100]) {
  test(`--dispatch lets the second repository in behind ${count} owner questions in the first, each queued just once`, (t) => {
    const sizes = { "example/first": count, "example/second": 1 };
    const hub = new World();
    t.after(() => hub.view.close());
    const config = structuredClone(rules);
    const deliveries = { source: "app", types: ["delivery.*"] };
    config.rules[0].emits = deliveries;
    config.rules[1].when = deliveries;
    hub.call("rules", config);
    const totals = [];
    let previous = 0;
    for (let round = 1; round <= 4; round++) {
      const result = run(sizes);
      hub.call("ingest", "app", { id: `tick-${round}`, type: "one" });
      const job = hub.call("claimNext", "w1", `poll-${round}`);
      assert.deepEqual(hub.finish(job.run, result).rejected, []);
      const queued = rows(hub.view, "runs", { rule: "two" }).map((r) => r.lane);
      assert.equal(queued.length, new Set(queued).size);
      const distinct = Object.keys(sizes).map((repo) => queued.filter((s) => s.startsWith(repo + "#")).length);
      const emitted = JSON.parse(hub.view.get("runs", job.run)!.emitted ?? "[]").length;
      t.diagnostic(`round ${round}: ${result.events.length} returned, ${emitted} new, ${distinct.join(" + ")} queued`);
      totals.push(distinct);
      assert.equal(emitted, queued.length - previous);
      previous = queued.length;
    }
    // Every round reads the same backlog, so it queues the same: the second repository is in from the first round, and
    // the first's 100th waits its turn until one ahead of it is answered.
    for (const total of totals) assert.deepEqual(total, [99, 1]);
  });
}

test("repositories take turns: a backlog in one leaves room for the others, oldest first in each", () => {
  const { events } = run({ "example/a": 150, "example/b": 150, "example/c": 1 });
  assert.equal(events.length, 100);
  const of = (repo: string) => events.filter((e) => e.subject.startsWith(`${repo}#`)).map((e) => e.subject);
  assert.deepEqual(of("example/c"), ["example/c#1"]);
  assert.deepEqual(
    of("example/a"),
    Array.from({ length: 50 }, (_, i) => `example/a#${i + 1}`),
  );
  assert.deepEqual(
    of("example/b"),
    Array.from({ length: 49 }, (_, i) => `example/b#${i + 1}`),
  );
  assert.deepEqual(run({ "example/a": 150, "example/b": 150, "example/c": 1 }).events, events);
});

test("an unreadable repository leaves the other repositories in the receipt", () => {
  const sizes = { "example/down": -1, "example/up": 1 };
  const { events } = run(sizes, { warning: /example\/down/ });
  assert.deepEqual(
    events.map((e) => [e.id, e.type]),
    [["example/up#1:1001:", "delivery.example.up.issue"]],
  );
});

test("a normal single-repository poll keeps its label ids, event types and order", () => {
  const { events } = run({ "example/app": 2 }, { dispatch: false });
  assert.deepEqual(
    events.map(({ id, type }) => [id, type]),
    [
      ["example/app#1:1001:", "issues.labeled"],
      ["example/app#2:1002:", "issues.labeled"],
    ],
  );
});
