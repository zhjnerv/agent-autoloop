// Failure modes: stdout contains non-protocol text; unknown tools execute arbitrary endpoints; malformed arguments reach
// the hub; an HTTP failure becomes a successful tool result; notifications get responses; source keys act as owner keys;
// a client is told a version number left behind by a release; a slow tool call holds up a ping or another call, or is
// dropped when the input ends while it's in hand; a U+2028 or U+2029 in a request, which JSON leaves as it is, cuts the
// line, so the request never gets an answer. An Agent asking through MCP sees only the newest page of runs and can't go
// back past it, can't list the finished runs of a single rule, or can't fall back to paging the state when no rule is
// given. A machine holding only the owner's key is offered the source's emit and tell, and asking for one is taken as
// the owner's key or ends the server instead of being refused. An answer carrying both a choice and a text of its own,
// or neither of them, is passed on for the hub to make sense of. A typo in an answer field reaches the hub and the
// client sees success even though its typed answer was lost.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer, type RequestListener } from "node:http";
import { versionName } from "../host/version.ts";
import { setup } from "./helpers.ts";
const home = setup("mcp");

/** The MCP server for real, against a stand-in hub, past its handshake. */
async function connect(
  hub: RequestListener,
  keys: Record<string, unknown> = { owner: "owner-key", source: { name: "app", key: "source-key" } },
) {
  const server = createServer(hub);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ url: `http://127.0.0.1:${(server.address() as any).port}`, ...keys }),
  );
  const child = spawn(process.execPath, ["bin/agent-autoloop.ts", "mcp"], {
    cwd: join(import.meta.dirname, ".."),
    env: process.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  // Watched from the start: it can be gone by the time a test looks.
  const closed = once(child, "close");
  let output = "";
  child.stdout.on("data", (b) => (output += b));
  const answers = () =>
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const answered = async (id: number) => {
    const end = Date.now() + 5_000;
    for (;;) {
      const answer = answers().find((answer) => answer.id === id);
      if (answer) return answer;
      if (Date.now() > end) assert.fail(`nothing came back for ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const close = async () => {
    child.stdin.end();
    child.kill();
    await closed.catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  send({ method: "notifications/initialized" });
  await answered(1);
  return { child, closed, send, answers, answered, close };
}

test("a machine holding only the owner's key is offered no source tool, and asking for one is refused", async () => {
  const calls: string[] = [];
  const mcp = await connect(
    (req, res) => {
      calls.push(req.url!);
      res.end(JSON.stringify({ ok: true }));
    },
    { owner: "owner-key" },
  );
  try {
    mcp.send({ id: 2, method: "tools/list" });
    const offered: string[] = (await mcp.answered(2)).result.tools.map((tool: any) => tool.name);
    assert.ok(offered.includes("answer"), "the owner's own tools are there");
    assert.deepEqual(
      offered.filter((name) => ["emit", "tell"].includes(name)),
      [],
      "the source's tools aren't offered where there's no source key",
    );
    mcp.send({ id: 3, method: "tools/call", params: { name: "emit", arguments: { id: "a", type: "one" } } });
    assert.equal((await mcp.answered(3)).error.code, -32602, "the source's tool isn't taken for the owner's");
    mcp.send({ id: 4, method: "ping" });
    assert.deepEqual((await mcp.answered(4)).result, {}, "and the server is still answering");
    assert.deepEqual(calls, [], "nothing reached the hub");
  } finally {
    await mcp.close();
  }
});

test("answer refuses an undeclared field before the call reaches the hub", async () => {
  const calls: string[] = [];
  const mcp = await connect((req, res) => {
    calls.push(req.url!);
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    mcp.send({
      id: 2,
      method: "tools/call",
      params: { name: "answer", arguments: { card: 3, choice: 1, txt: "我写的回答" } },
    });
    assert.equal((await mcp.answered(2)).error?.code, -32602);
    assert.deepEqual(calls, []);
    mcp.send({ id: 3, method: "ping" });
    assert.deepEqual((await mcp.answered(3)).result, {});
    mcp.send({ id: 4, method: "tools/call", params: { name: "answer", arguments: { card: 3, choice: 1 } } });
    assert.equal((await mcp.answered(4)).result.isError, undefined);
    assert.deepEqual(calls, ["/v1/cards/3/answer"]);
  } finally {
    await mcp.close();
  }
});

test("MCP stdio initializes and exposes only the typed hub operations", async () => {
  const calls: any[] = [];
  const server = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    res.statusCode = req.url?.includes("999") ? 404 : 200;
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${(server.address() as any).port}`,
      owner: "owner-key",
      source: { name: "app", key: "source-key" },
    }),
  );
  const child = spawn(process.execPath, ["bin/agent-autoloop.ts", "mcp"], {
    cwd: join(import.meta.dirname, ".."),
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let err = "";
  child.stdout.on("data", (b) => (output += b));
  child.stderr.on("data", (b) => (err += b));
  const messages = [
    {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "status", arguments: {} } },
    { id: 4, method: "tools/call", params: { name: "why", arguments: { run: -1 } } },
    { id: 5, method: "tools/call", params: { name: "why", arguments: { run: 999 } } },
    { id: 6, method: "tools/call", params: { name: "request", arguments: { path: "/etc/passwd" } } },
    { id: 7, method: "tools/call", params: { name: "emit", arguments: { id: "a", type: "one" } } },
    { id: 8, method: "tools/call", params: { name: "pause", arguments: { rule: "巡检", reason: "上游在修" } } },
    { id: 9, method: "tools/call", params: { name: "resume", arguments: { rule: "巡检" } } },
    { id: 10, method: "tools/call", params: { name: "run", arguments: { rule: "巡检", reason: "看一眼" } } },
    {
      id: 11,
      method: "tools/call",
      params: { name: "replay", arguments: { rule: "巡检", since: "2026-11-11T08:59:12.345Z" } },
    },
  ];
  child.stdin.end(messages.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n");
  await once(child, "close");
  server.close();
  assert.equal(child.exitCode, 0, err);
  const responses = output
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(responses.length, 11);
  assert.equal(
    responses[0].result.serverInfo.version,
    versionName(),
    "it says which version it is, not a number left behind",
  );
  const get = (id: number) => responses.find((r) => r.id === id);
  assert.equal(get(1).result.protocolVersion, "2025-11-25");
  for (const name of ["answer", "pause", "resume", "run", "replay", "runs"])
    assert.ok(get(2).result.tools.some((t: any) => t.name === name));
  assert.equal(get(3).result.isError, undefined);
  assert.equal(get(4).error.code, -32602);
  assert.equal(get(5).result.isError, true);
  assert.equal(get(6).error.code, -32602);
  // Calls run side by side, so they can reach the hub in any order.
  assert.deepEqual(calls.toSorted(), [
    ["/v1/events", "Bearer source-key"],
    ["/v1/rules/%E5%B7%A1%E6%A3%80/pause", "Bearer owner-key"],
    ["/v1/rules/%E5%B7%A1%E6%A3%80/replay", "Bearer owner-key"],
    ["/v1/rules/%E5%B7%A1%E6%A3%80/resume", "Bearer owner-key"],
    ["/v1/rules/%E5%B7%A1%E6%A3%80/run", "Bearer owner-key"],
    ["/v1/runs/999/why", "Bearer owner-key"],
    ["/v1/state", "Bearer owner-key"],
  ]);
});

test("status goes back a page of runs when given before; runs lists finished runs by rule, or pages state", async () => {
  const finished = { id: 40, rule: "巡检", state: "done" };
  const urls: string[] = [];
  const mcp = await connect((req, res) => {
    urls.push(req.url!);
    res.end(
      JSON.stringify({
        now: "2026-11-10T02:00:00.000Z",
        timezone: "Asia/Shanghai",
        runs: [finished],
        hasMore: false,
        nextBefore: null,
      }),
    );
  });
  try {
    mcp.send({ id: 2, method: "tools/call", params: { name: "status", arguments: { before: 41 } } });
    assert.equal((await mcp.answered(2)).result.isError, undefined);
    mcp.send({ id: 3, method: "tools/call", params: { name: "runs", arguments: { rule: "巡检", before: 41 } } });
    const byRule = (await mcp.answered(3)).result;
    assert.equal(byRule.isError, undefined);
    assert.deepEqual(JSON.parse(byRule.content[0].text), { runs: [finished], before: null });
    mcp.send({ id: 4, method: "tools/call", params: { name: "runs", arguments: {} } });
    const paged = (await mcp.answered(4)).result;
    assert.equal(paged.isError, undefined);
    assert.deepEqual(JSON.parse(paged.content[0].text), { runs: [finished], before: null });
    assert.deepEqual(urls, ["/v1/state?before=41", "/v1/runs?rule=%E5%B7%A1%E6%A3%80&before=41", "/v1/state"]);
  } finally {
    await mcp.close();
  }
});

test("U+2028 and U+2029 in a request are part of the line", async () => {
  let told = "";
  const mcp = await connect(async (req, res) => {
    for await (const chunk of req) told += chunk;
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const text = "第一行 第二行 第三行";
    mcp.send({ id: 2, method: "tools/call", params: { name: "tell", arguments: { key: "k", text } } });
    assert.equal((await mcp.answered(2)).result.isError, undefined);
    assert.deepEqual(JSON.parse(told), { key: "k", text });
    assert.ok(!mcp.answers().some((answer) => answer.error), "and no pieces of it were taken for requests");
  } finally {
    await mcp.close();
  }
});

test("a slow tool call holds up neither a ping nor another call, and is still answered after the input ends", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const mcp = await connect(async (req, res) => {
    if (req.url === "/v1/state") await held;
    res.end(JSON.stringify({ asked: req.url }));
  });
  try {
    mcp.send({ id: 2, method: "tools/call", params: { name: "status", arguments: {} } });
    mcp.send({ id: 3, method: "ping" });
    assert.deepEqual((await mcp.answered(3)).result, {});
    mcp.send({ id: 4, method: "tools/call", params: { name: "why", arguments: { run: 1 } } });
    assert.match((await mcp.answered(4)).result.content[0].text, /runs\/1\/why/);
    assert.ok(!mcp.answers().some((answer) => answer.id === 2), "it's still with the hub");
    mcp.child.stdin.end();
    release();
    assert.match((await mcp.answered(2)).result.content[0].text, /v1\/state/);
    await mcp.closed;
    assert.equal(mcp.child.exitCode, 0);
  } finally {
    release();
    await mcp.close();
  }
});

test("an answer carrying both a choice and its own text, or neither, never reaches the hub", async () => {
  const calls: [string, string][] = [];
  const mcp = await connect(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.url!, body]);
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const both = { card: 7, choice: 0, text: "看过了" };
    mcp.send({ id: 2, method: "tools/call", params: { name: "answer", arguments: both } });
    assert.equal((await mcp.answered(2)).error?.code, -32602, "a choice and its own text is two answers at once");
    mcp.send({ id: 3, method: "tools/call", params: { name: "answer", arguments: { card: 7 } } });
    assert.equal((await mcp.answered(3)).error?.code, -32602, "and neither of them is no answer");
    assert.deepEqual(calls, [], "neither was taken for an answer and sent on");
    mcp.send({ id: 4, method: "tools/call", params: { name: "answer", arguments: { card: 7, choice: 0 } } });
    assert.equal((await mcp.answered(4)).result.isError, undefined, "the first option is a choice, not an absent one");
    mcp.send({ id: 5, method: "tools/call", params: { name: "answer", arguments: { card: 7, text: "看过了" } } });
    assert.equal((await mcp.answered(5)).result.isError, undefined, "and a text of its own is the other answer");
    assert.deepEqual(calls, [
      ["/v1/cards/7/answer", JSON.stringify({ choice: 0 })],
      ["/v1/cards/7/answer", JSON.stringify({ text: "看过了" })],
    ]);
  } finally {
    await mcp.close();
  }
});
