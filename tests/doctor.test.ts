// `doctor` says what is wrong on this machine, and its exit status has to carry that, or a script reading it sees a
// broken install as fine. Failure cases: a machine that was never set up reports what is missing but ends 0; a hub that
// refuses the connection is reported but ends 0; the status is set only once at the end, so the one path that returns
// early loses it; a hub URL copied with a trailing slash makes the health check ask for `//healthz`, so a working remote
// hub is reported as unreachable; a channel whose last card wasn't delivered isn't reported, or whether it gave up
// retrying isn't said. These cases need no service manager, so they run on every platform.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = join(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "agent-autoloop-doctor-"));
after(() => rmSync(home, { recursive: true, force: true }));

const doctor = (env: NodeJS.ProcessEnv) => {
  const clean = { ...process.env, ...env };
  delete clean.AGENT_AUTOLOOP_RULES;
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "bin/agent-autoloop.ts", "doctor"], {
    cwd: root,
    env: clean,
    encoding: "utf8",
    timeout: 60_000,
  });
};

test("a machine that was never set up is told so, and the status says it isn't fine", () => {
  const unset = join(home, "nothing-installed");
  const done = doctor({ AGENT_AUTOLOOP_HOME: unset });
  assert.match(done.stdout, /还没装好/);
  assert.equal(done.status, 1, "the status a script reads has to be a failure");
});

test("a hub that refuses the connection is reported, and the status says it isn't fine", async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  const configured = join(home, "configured");
  mkdirSync(configured);
  writeFileSync(
    join(configured, "config.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, worker: { name: "w", key: "k" } }),
  );
  const done = doctor({ AGENT_AUTOLOOP_HOME: configured });
  assert.match(done.stdout, /连不上中台/);
  assert.equal(done.status, 1, "the status a script reads has to be a failure");
});

test("doctor reaches a configured hub whose address ends in a slash", async (t) => {
  const server = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createServer } from "node:http";
       const server = createServer((request, response) => {
         if (request.url !== "/healthz") { response.statusCode = 404; return response.end(); }
         response.setHeader("content-type", "application/json");
         response.end(JSON.stringify({ ok: true, commit: "healthy123456" }));
       });
       server.listen(0, "127.0.0.1", () => console.log(server.address().port));`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(async () => {
    server.kill("SIGKILL");
    if (server.exitCode === null) await once(server, "exit");
  });
  const [ready] = (await once(server.stdout, "data")) as [Buffer];
  const configured = join(home, "trailing-slash");
  mkdirSync(configured);
  writeFileSync(
    join(configured, "config.json"),
    JSON.stringify({ url: `http://127.0.0.1:${ready.toString().trim()}/`, worker: { name: "w", key: "k" } }),
  );

  const done = doctor({ AGENT_AUTOLOOP_HOME: configured });
  assert.match(done.stdout, /中台 .*healthy12345/);
  assert.doesNotMatch(done.stdout, /连不上中台/);
});

test("doctor reports a channel's last card that wasn't delivered and whether it gave up", async (t) => {
  const state = {
    agents: [],
    channels: [
      {
        id: "chat",
        name: "聊天",
        online: true,
        lastFailure: { card: 12, tries: 3, error: "session not ready", givenUp: true },
      },
      {
        id: "plain",
        name: "文字",
        online: true,
        lastFailure: { card: 9, tries: 1, error: "timeout", givenUp: false },
      },
    ],
  };
  const server = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createServer } from "node:http";
       const state = ${JSON.stringify(state)};
       const server = createServer((request, response) => {
         response.setHeader("content-type", "application/json");
         if (request.url === "/healthz") return response.end(JSON.stringify({ ok: true, commit: "healthy123456" }));
         if (request.url === "/v1/state") return response.end(JSON.stringify(state));
         response.statusCode = 404;
         response.end();
       });
       server.listen(0, "127.0.0.1", () => console.log(server.address().port));`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(async () => {
    server.kill("SIGKILL");
    if (server.exitCode === null) await once(server, "exit");
  });
  const [ready] = (await once(server.stdout, "data")) as [Buffer];
  const configured = join(home, "last-failure");
  mkdirSync(configured);
  writeFileSync(
    join(configured, "config.json"),
    JSON.stringify({ url: `http://127.0.0.1:${ready.toString().trim()}`, owner: "owner-key" }),
  );

  const done = doctor({ AGENT_AUTOLOOP_HOME: configured });
  assert.match(done.stdout, /聊天最近一张卡片（#12）没送到：session not ready（试了 3 次，已经不再重试）/);
  const plain = done.stdout.split("\n").find((line) => line.includes("文字最近一张卡片"))!;
  assert.match(plain, /文字最近一张卡片（#9）没送到：timeout（试了 1 次）/);
  assert.doesNotMatch(plain, /不再重试/);
});
