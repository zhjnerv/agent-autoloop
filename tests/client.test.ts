// Failure modes: a successful response that is empty or not JSON is accepted as null, so the CLI, worker or MCP fails
// later and hides which hub door broke; an error response loses the hub's useful JSON message or leaks its raw body.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { HubError, hubClient } from "../protocol/client.ts";

const server = createServer((request, response) => {
  const kind = request.url!.split("/")[1];
  if (kind === "valid") return void response.end(JSON.stringify({ ok: true }));
  if (kind === "broken") return void response.end("not-json-secret");
  if (kind === "empty") return void response.end();
  response.statusCode = 503;
  if (kind === "json-error") return void response.end(JSON.stringify({ error: "稍后再试" }));
  response.end("gateway-secret");
});
let base = "";
before(async () => {
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);

const state = (kind: string) => hubClient(`${base}/${kind}`, "key").state();

test("a successful hub response must contain JSON", async () => {
  assert.deepEqual(await state("valid"), { ok: true });
  for (const kind of ["broken", "empty"]) {
    await assert.rejects(state(kind), (error: any) => {
      assert.ok(error instanceof HubError);
      assert.equal(error.status, 200);
      assert.match(error.message, new RegExp(`/${kind}/v1/state.*不是 JSON`));
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }
});

test("an unsuccessful hub response keeps JSON errors and falls back to its status", async () => {
  await assert.rejects(state("json-error"), (error: any) => {
    assert.ok(error instanceof HubError);
    assert.equal(error.status, 503);
    assert.equal(error.message, "稍后再试");
    return true;
  });
  await assert.rejects(state("text-error"), (error: any) => {
    assert.ok(error instanceof HubError);
    assert.equal(error.status, 503);
    assert.equal(error.message, "中台返回 503");
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});
