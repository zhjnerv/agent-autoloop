// A question from a different rule looks like a trial and gets answered, even when no rule took the event.
// A question still open from an earlier trial of the same rule must remain usable.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { setup } from "./helpers.ts";

const home = setup("try-routing");
const bin = join(import.meta.dirname, "..", "bin", "agent-autoloop.ts");

async function trial(routed: string[], paused: string[] = []) {
  const ask = { kind: "ask", options: ["甲", "乙"] };
  const cards = [
    { ...ask, id: 2, rule: "回归检查", title: "试跑：选择用例集" },
    { ...ask, id: 1, rule: "测试助手", title: "试跑：选一个颜色" },
  ];
  const runs = [
    { id: 1, rule: "试一下", state: "queued", attempts: 1, error: "连接失败", notBefore: "2026-11-04T10:00:00Z" },
  ];
  const hub = createServer((request, response) => {
    if (request.url === "/v1/events") response.end(JSON.stringify({ event: 3, duplicate: false, routed, paused }));
    else if (request.url === "/v1/state") response.end(JSON.stringify({ runs, cards }));
    else response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(hub, "listening");
  try {
    const url = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    writeFileSync(join(home, "config.json"), JSON.stringify({ url, owner: "owner", source: { key: "source" } }));
    return await promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "try"], {
      timeout: 10_000,
      windowsHide: true,
    }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error) => error as { code: number; stdout: string; stderr: string },
    );
  } finally {
    hub.close();
  }
}

test("try stops if no rule took its event, including when the rule was paused", async () => {
  for (const paused of [[], ["测试助手"]]) {
    const result = await trial([], paused);
    assert.equal(result.code, 1);
    assert.match(result.stderr, paused.length ? /暂停.*测试助手/ : /没有规则.*try\.start/);
    assert.doesNotMatch(result.stdout, /开始干活|agent-autoloop answer/);
  }
});

test("try reuses the routed rule's open question and skips another rule's newer one", async () => {
  const result = await trial(["测试助手"], ["回归检查"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /agent-autoloop answer 1 /);
  assert.doesNotMatch(result.stdout, /选择用例集|上一次没跑成/);
});
