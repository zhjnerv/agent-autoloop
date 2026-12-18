// Historical output must not make the worker scan the disk every poll or wait for cleanup before talking to the hub, and
// whoever holds the worker must not see an empty hand before its first round.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers.ts";

const home = setup("worker-active");
const { createWorker } = await import("../worker/worker.ts");
const { HubError } = await import("../protocol/client.ts");
const runs = join(home, "worker", "runs");

test("polls with one recovered result and 4,488 historical directories", async (t) => {
  for (let id = 1; id < 4489; id++) fs.mkdirSync(join(runs, `${id}-1`), { recursive: true });
  const dir = join(runs, "4489-1");
  fs.mkdirSync(dir);
  const file = join(dir, "entry.json");
  const result = { outcome: "done", summary: "已完成" };
  fs.writeFileSync(file, JSON.stringify({ run: 4489, token: "result-token", dir, result }));
  const listing = t.mock.method(fs, "readdirSync");
  const asyncListing = t.mock.method(fs.promises, "readdir");
  syncBuiltinESMExports();
  const calls: number[][] = [];
  let receipts = 0;
  const worker = createWorker({
    name: "test",
    hub: {
      async work({ running }) {
        calls.push(running ?? []);
        return { job: null, cancel: [] };
      },
      async started() {
        return { ok: true };
      },
      async result(run, token, data) {
        assert.deepEqual([run, token, data], [4489, "result-token", result]);
        if (++receipts === 1) throw new HubError(503, "try again");
        return { rejected: [] };
      },
    },
  });
  try {
    assert.deepEqual(
      (await worker.entries()).map((entry) => entry.run),
      [4489],
      "whoever holds the worker sees the run in hand before its first round",
    );
    await worker.tick();
    await worker.tidy();
    assert.deepEqual(calls[0], [4489]);
    assert.ok(fs.existsSync(file), "a failed receipt stays available for restart");
    listing.mock.resetCalls();
    asyncListing.mock.resetCalls();
    await worker.tick();
    await worker.tick();
    assert.deepEqual(calls, [[4489], [], []]);
    assert.equal(receipts, 2);
    assert.ok(!fs.existsSync(file), "an acknowledged receipt is released");
    assert.ok(fs.existsSync(join(runs, "1-1")), "recent output stays available");
    assert.ok(
      ![...listing.mock.calls, ...asyncListing.mock.calls].some(({ arguments: [dir] }) => dir === runs),
      "steady-state heartbeat and receipt never list the historical directory",
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("an outstanding historical deletion leaves the worker free to poll the hub", { timeout: 10_000 }, async (t) => {
  const old = join(runs, "4490-1");
  fs.mkdirSync(old, { recursive: true });
  const past = new Date(Date.now() - 15 * 24 * 3600_000);
  fs.utimesSync(old, past, past);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const remove = fs.promises.rm;
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof remove>) => {
    if (args[0] === old) {
      started.resolve();
      await release.promise;
    }
    return remove(...args);
  });
  let polls = 0;
  const worker = createWorker({
    name: "test",
    hub: {
      async work() {
        polls++;
        return { job: null, cancel: [] };
      },
      async started() {
        return { ok: true };
      },
      async result() {
        return { rejected: [] };
      },
    },
  });
  try {
    await worker.tick();
    assert.ok(fs.existsSync(old), "the first poll does not wait for historical deletion");
    await started.promise;
    await worker.tick();
    assert.equal(polls, 2);
  } finally {
    release.resolve();
    await worker.tidy();
  }
  assert.ok(!fs.existsSync(old));
});

test("recovery retries a known run whose receipt file was temporarily unreadable", async (t) => {
  const dir = join(runs, "4491-1");
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "entry.json");
  fs.writeFileSync(file, JSON.stringify({ run: 4491, token: "receipt", dir, result: { outcome: "done" } }));
  const read = fs.promises.readFile;
  let blocked = true;
  t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof read>) => {
    if (args[0] === file && blocked) throw Object.assign(new Error("file busy"), { code: "EBUSY" });
    return read(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const receipts: number[] = [];
  const worker = createWorker({
    name: "test",
    hub: {
      async work() {
        return { job: null, cancel: [] };
      },
      async started() {
        return { ok: true };
      },
      async result(run) {
        receipts.push(run);
        return { rejected: [] };
      },
    },
  });
  await worker.tick();
  assert.deepEqual(receipts, []);
  blocked = false;
  await worker.tick();
  assert.deepEqual(receipts, [4491]);
  await worker.tidy();
});

test("a pending recovery read yields to other work before polling for a job", async (t) => {
  const dir = join(runs, "4492-1");
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "entry.json");
  fs.writeFileSync(file, JSON.stringify({ run: 4492, token: "receipt", dir, result: { outcome: "done" } }));
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = fs.promises.readFile;
  t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof read>) => {
    if (args[0] === file) {
      blocked.resolve();
      await release.promise;
    }
    return read(...args);
  });
  const calls: string[] = [];
  const worker = createWorker({
    name: "test",
    hub: {
      async work() {
        calls.push("poll");
        return { job: null, cancel: [] };
      },
      async started() {
        return { ok: true };
      },
      async result(run) {
        calls.push(`receipt ${run}`);
        return { rejected: [] };
      },
    },
  });
  const first = worker.tick();
  try {
    const phase = await Promise.race([blocked.promise.then(() => "recovering"), first.then(() => "polled")]);
    assert.equal(phase, "recovering");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, []);
  } finally {
    release.resolve();
    await first;
    await worker.tidy();
  }
  assert.deepEqual(calls, ["receipt 4492", "poll"]);
});

test("a result is released only once the hub's answer says what it applied", async () => {
  const dir = join(runs, "4493-1");
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "entry.json");
  fs.writeFileSync(file, JSON.stringify({ run: 4493, token: "receipt", dir, result: { outcome: "done" } }));
  // What a proxy in front of the hub can answer with a 200: a page that isn't JSON, nothing, or JSON that isn't the hub's.
  const answers: (() => unknown)[] = [
    () => {
      throw new HubError(200, "中台 https://hub.example/v1/runs/4493/result 返回的成功响应不是 JSON");
    },
    () => null,
    () => ({}),
    () => ({ rejected: [] }),
  ];
  let receipts = 0;
  const worker = createWorker({
    name: "test",
    hub: {
      async work() {
        return { job: null, cancel: [] };
      },
      async started() {
        return { ok: true };
      },
      async result(): Promise<any> {
        return answers[receipts++]!();
      },
    },
  });
  for (let round = 1; round <= 3; round++) {
    await worker.tick();
    assert.equal(receipts, round);
    assert.ok(fs.existsSync(file), `an unconfirmed hand-in (${round}) keeps the result to send again`);
  }
  await worker.tick();
  assert.equal(receipts, 4);
  assert.ok(!fs.existsSync(file), "the hub's own answer releases it");
  await worker.tidy();
});

test("a result the hub refuses outright is still dropped", async () => {
  const dir = join(runs, "4494-1");
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, "entry.json");
  fs.writeFileSync(file, JSON.stringify({ run: 4494, token: "receipt", dir, result: { outcome: "done" } }));
  const worker = createWorker({
    name: "test",
    hub: {
      async work() {
        return { job: null, cancel: [] };
      },
      async started() {
        return { ok: true };
      },
      async result() {
        throw new HubError(409, "这一次执行已经交过不一样的结果");
      },
    },
  });
  await worker.tick();
  assert.ok(!fs.existsSync(file));
  await worker.tidy();
});
