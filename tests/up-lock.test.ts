// Who holds up.pid. Failure cases: the number left behind is this very process's own (always so for pid 1 in a container, and
// possible after any restart), so it says it's already running and can't start until someone deletes the file; a second one
// starts beside one that really is running.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const bin = join(import.meta.dirname, "..", "bin", "agent-autoloop.ts");
const program = ["--disable-warning=ExperimentalWarning", bin];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

test("a number left in up.pid that is now its own doesn't stop it starting; a second one still can't", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "agent-autoloop-up-lock-"));
  const standIns = join(home, "stand-ins");
  mkdirSync(standIns);
  for (const name of ["launchctl", "osascript", "notify-send"]) {
    writeFileSync(join(standIns, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_AUTOLOOP_HOME: home,
    DISPLAY: ":99",
    PATH: `${standIns}:${process.env.PATH}`,
    SHELL: "/bin/sh",
  };
  delete env.AGENT_AUTOLOOP_RULES;
  delete env.AGENT_AUTOLOOP_PUBLIC_URL;
  const port = await freePort();
  const init = spawnSync(
    process.execPath,
    [...program, "init", "--no-service", "--command", "true {prompt}", "--port", String(port)],
    { env, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(init.status, 0, init.stderr);

  // exec keeps the shell's number, so the file names the process that's about to read it, as a restart that drew it would.
  const wrote = 'printf %s "$$" > "$AGENT_AUTOLOOP_HOME/up.pid"; exec "$@"';
  const up = spawn("/bin/sh", ["-c", wrote, "sh", process.execPath, ...program, "up"], { env, stdio: "ignore" });
  const ended = new Promise((resolve) => up.once("exit", resolve));
  t.after(async () => {
    up.kill("SIGTERM");
    await ended;
    rmSync(home, { recursive: true, force: true });
  });

  const { url } = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  let ready = false;
  for (let i = 0; i < 100 && !ready && up.exitCode === null; i++) {
    ready = await fetch(`${url}/healthz`).then(
      (response) => response.ok,
      () => false,
    );
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, "it started");
  assert.equal(readFileSync(join(home, "up.pid"), "utf8"), String(up.pid));

  const second = spawnSync(process.execPath, [...program, "up"], { env, encoding: "utf8", timeout: 30_000 });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /已经在跑了/);
});

test("simultaneous starts still leave only one process running", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "agent-autoloop-up-race-"));
  const barrier = join(home, "barrier");
  mkdirSync(barrier);
  writeFileSync(
    join(home, "config.json"),
    `${JSON.stringify({ url: "http://127.0.0.1:1", worker: { name: "test", key: "unused" } })}\n`,
  );

  // Make every real process observe the same absent pid file before any of them may create it. This only widens the
  // check/write window; the lock, pid file and worker startup all still use the production implementation.
  const preload = join(home, "barrier.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const original = fs.existsSync;
fs.existsSync = (file) => {
  if (file === process.env.LOCK_FILE && !original(file)) {
    fs.writeFileSync(process.env.LOCK_READY, "");
    const deadline = Date.now() + 10_000;
    while (fs.readdirSync(process.env.LOCK_BARRIER).length < Number(process.env.LOCK_PARTICIPANTS)) {
      if (Date.now() > deadline) throw new Error("lock test barrier timed out");
    }
    return false;
  }
  return original(file);
};
syncBuiltinESMExports();
`,
  );

  const participants = 8;
  const errors = new Map<ReturnType<typeof spawn>, string>();
  const children = Array.from({ length: participants }, (_, index) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGENT_AUTOLOOP_HOME: home,
      LOCK_BARRIER: barrier,
      LOCK_FILE: join(home, "up.pid"),
      LOCK_PARTICIPANTS: String(participants),
      LOCK_READY: join(barrier, String(index)),
    };
    delete env.AGENT_AUTOLOOP_RUN;
    delete env.AGENT_AUTOLOOP_CONTEXT;
    const child = spawn(process.execPath, ["--import", preload, ...program, "up"], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    errors.set(child, "");
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk) => errors.set(child, errors.get(child)! + chunk));
    return child;
  });
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) resolve();
            else child.once("exit", () => resolve());
          }),
      ),
    );
    rmSync(home, { recursive: true, force: true });
  });

  for (let tries = 0; tries < 100 && readdirSync(barrier).length < participants; tries++) await wait(100);
  assert.equal(readdirSync(barrier).length, participants, "every process reached the lock race");
  for (let tries = 0; tries < 100 && children.filter((child) => child.exitCode === null).length > 1; tries++)
    await wait(20);
  const running = children.filter((child) => child.exitCode === null && child.signalCode === null);
  assert.equal(running.length, 1, `${running.length} simultaneous processes stayed running`);
  const rejected = children.filter((child) => !running.includes(child)).map((child) => errors.get(child)!);
  assert.ok(
    rejected.every((stderr) => /已经在跑了/.test(stderr)),
    rejected.join("\n"),
  );
});

test("a claim on a stale up.pid left by a crash, its number now another process's, doesn't keep it from starting", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "agent-autoloop-up-reclaim-"));
  writeFileSync(
    join(home, "config.json"),
    `${JSON.stringify({ url: "http://127.0.0.1:1", worker: { name: "test", key: "unused" } })}\n`,
  );
  // A process that died while taking over up.pid: its claim stays, and its number is now one that's alive (pid 1).
  const stale = "4194300";
  writeFileSync(join(home, "up.pid"), stale);
  const claim = join(home, `up.pid.reclaim-${createHash("sha256").update(stale).digest("hex")}`);
  writeFileSync(claim, "1");
  const then = new Date(Date.now() - 120_000);
  utimesSync(claim, then, then);

  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_AUTOLOOP_HOME: home };
  delete env.AGENT_AUTOLOOP_RUN;
  delete env.AGENT_AUTOLOOP_CONTEXT;
  const up = spawn(process.execPath, [...program, "up"], { env, stdio: "ignore" });
  const ended = new Promise((resolve) => up.once("exit", resolve));
  t.after(async () => {
    up.kill("SIGKILL");
    await ended;
    rmSync(home, { recursive: true, force: true });
  });

  let held = "";
  for (let tries = 0; tries < 100 && held !== String(up.pid) && up.exitCode === null; tries++) {
    await wait(100);
    try {
      held = readFileSync(join(home, "up.pid"), "utf8");
    } catch {}
  }
  assert.equal(held, String(up.pid), "it took over up.pid");
});
