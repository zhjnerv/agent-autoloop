// A rule's history must keep the same rows and linked events as state, across the page boundary, without listing active runs.
// Listing runs without a rule must not open history to anyone but the owner, and an empty rule name or a cursor that isn't
// a run number must be refused by both runs and state rather than read as "every rule" or "from the start".
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { hubClient } from "../protocol/client.ts";
import { at, setup } from "./helpers.ts";

setup("rule-history");
const hub = await import("./hub.ts");
const { serve } = await import("../host/http.ts");

test("finished runs page across rules with their events, even across newer unfinished work", async () => {
  const server = serve(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const owner = hubClient(base, hub.addKey("owner", "reader"));
    for (let i = 0; i < 21; i++) {
      hub.ingest("app", { id: String(i), type: "feedback.new", subject: String(i) }, at(i));
      const job = hub.claimNext("w1", String(i), at(i))!;
      hub.finish(job.run, job.token, { outcome: "done" }, at(i));
    }
    hub.ingest("app", { id: "pending", type: "feedback.new", subject: "pending" }, at(22));
    hub.ingest("ops", { id: "alarm", type: "alert.raised", subject: "alarm" }, at(23));
    for (const worker of ["w1", "w2"]) {
      const job = hub.claimNext(worker, `alarm-${worker}`, at(23))!;
      hub.finish(job.run, job.token, { outcome: "done" }, at(23));
    }
    const state = await owner.state();
    const expected = state.runs.filter((run: any) => run.rule === "意见" && run.state === "done");
    const first = await owner.ruleRuns("意见");
    assert.deepEqual(first.runs, expected.slice(0, 20));
    assert.equal(first.nextBefore, expected[19].id);
    const next = await owner.ruleRuns("意见", first.nextBefore);
    assert.deepEqual(next.runs, expected.slice(20));
    assert.equal(next.nextBefore, null);
    assert.deepEqual((await owner.ruleRuns("absent")).runs, []);
    const allExpected = state.runs.filter((run: any) => !["queued", "claimed"].includes(run.state));
    const allFirst = await owner.ruleRuns();
    assert.deepEqual(allFirst.runs, allExpected.slice(0, 20));
    assert.equal(allFirst.nextBefore, allExpected[19].id);
    const allNext = await owner.ruleRuns(undefined, allFirst.nextBefore);
    assert.deepEqual(allNext.runs, allExpected.slice(20));
    assert.equal(allNext.nextBefore, null);
    await assert.rejects(hubClient(base, hub.addKey("source", "app")).ruleRuns("意见"), { status: 401 });
    await assert.rejects(owner.ruleRuns("意见", 0), { status: 400 });
    const keys = {
      owner: hub.addKey("owner", "raw"),
      source: hub.addKey("source", "app2"),
      worker: hub.addKey("worker", "w9"),
    };
    const get = (path: string, key?: string) =>
      fetch(`${base}${path}`, { headers: key ? { authorization: `Bearer ${key}` } : {} }).then(
        (response) => response.status,
      );
    assert.equal(await get("/v1/runs"), 401, "no key");
    assert.equal(await get("/v1/runs", keys.source), 401, "a source's key");
    assert.equal(await get("/v1/runs", keys.worker), 401, "a worker's key");
    for (const query of ["rule=", "before=0", "before=abc", "before=-1", "before=1e3", "before=9007199254740993"]) {
      assert.equal(await get(`/v1/runs?${query}`, keys.owner), 400, query);
      if (!query.startsWith("rule=")) assert.equal(await get(`/v1/state?${query}`, keys.owner), 400, query);
    }
    assert.equal(await get("/v1/runs", keys.owner), 200);
    assert.equal(await get("/v1/state", keys.owner), 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
