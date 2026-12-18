// Everything this machine does, in one process: the hub, the worker and its channels, whichever config.json says. They
// speak the same protocol to each other here as they would across the world. A stop leaves agents running: they're
// detached, and the worker finds them again when it's back.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadChannel } from "./channels.ts";
import { cantListen, parseListen, readConfig, type ChannelConfig } from "./config.ts";
import { HOME } from "./home.ts";
import { runningUp } from "./service.ts";
import { commitOf } from "./version.ts";
import { hubClient } from "../protocol/client.ts";
import { createWorker } from "../worker/worker.ts";

const log = (who: string) => (line: string) => console.log(`${new Date().toISOString()} [${who}] ${line}`);

/** Only one of these per install: a second would take work beside the first. */
function lock() {
  const file = path.join(HOME, "up.pid");
  const owner = String(process.pid);
  const release = (held: string, expected: string) => {
    try {
      if (readFileSync(held, "utf8") === expected) unlinkSync(held);
    } catch {}
  };
  const unlock = () => release(file, owner);
  const pause = new Int32Array(new SharedArrayBuffer(4));

  while (true) {
    const running = runningUp();
    if (running !== null) {
      // Its own number is what was left behind: pid 1 every time in a container, and a matter of luck after a restart.
      if (running === process.pid) return unlock;
      throw new Error(`已经在跑了（进程 ${running}）`);
    }
    try {
      writeFileSync(file, owner, { flag: "wx" });
      return unlock;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const occupied = runningUp();
    if (occupied !== null) {
      if (occupied === process.pid) return unlock;
      throw new Error(`已经在跑了（进程 ${occupied}）`);
    }

    // A crashed process may leave up.pid behind. Only one new process may remove the exact stale value it observed;
    // otherwise two simultaneous recoveries could delete the new lock one of them just acquired.
    let stale: string;
    try {
      stale = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const reclaim = `${file}.reclaim-${createHash("sha256").update(stale).digest("hex")}`;
    try {
      writeFileSync(reclaim, owner, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const reclaimer = readFileSync(reclaim, "utf8");
        // A claim is held for one look at a process. One older than a minute was left by a crash, and its number may be
        // someone else's by now, after a restart: waiting on it would keep this from ever starting.
        let left = Math.abs(Date.now() - statSync(reclaim).mtimeMs) > 60_000;
        try {
          process.kill(Number(reclaimer), 0);
        } catch (signalError) {
          if ((signalError as NodeJS.ErrnoException).code === "ESRCH") left = true;
        }
        if (left) release(reclaim, reclaimer);
      } catch {}
      Atomics.wait(pause, 0, 0, 10);
      continue;
    }
    try {
      const recovered = runningUp();
      if (recovered !== null) {
        if (recovered === process.pid) return unlock;
        throw new Error(`已经在跑了（进程 ${recovered}）`);
      }
      // Checked last, right before removing it: a claim taken over above may have let another start in the meantime.
      if (readFileSync(file, "utf8") !== stale) continue;
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      release(reclaim, owner);
    }
  }
}

/** secrets.env: what an adapter needs to check a webhook, kept out of rules.json. */
function loadSecrets() {
  const file = path.join(HOME, "secrets.env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** What runs beside the hub is started again however it stops, after a pause: one that returned at once would hog it. */
async function keepRunning(say: (line: string) => void, run: () => Promise<unknown>, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await run();
      if (signal.aborted) return;
      say("stopped; starting again in 30 seconds");
    } catch (error) {
      say(`stopped: ${error}; starting again in 30 seconds`);
    }
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
}

function keepChannelRunning(id: string, { use, key, ...options }: ChannelConfig, url: string, signal: AbortSignal) {
  const say = log(id);
  return keepRunning(
    say,
    async () => {
      const start = await loadChannel(use ?? id);
      await start({ hub: hubClient(url, key), options, log: say, signal });
    },
    signal,
  );
}

export async function up() {
  // Everything an Agent starts belongs to its turn: Windows ends the turn's job when the turn ends, and Unix signals the
  // whole process group when it stops one. Restarting the hub that runs the turn from inside it would take that hub along.
  // A throwaway hub on another home, as tests and acceptance runs start, goes with the turn as it should.
  const { AGENT_AUTOLOOP_RUN: run, AGENT_AUTOLOOP_CONTEXT: context } = process.env;
  const turn = run && context ? path.relative(HOME, context) : "";
  if (turn && !turn.startsWith("..") && !path.isAbsolute(turn))
    throw new Error(
      `这是在第 ${run} 轮 Agent 里启动这个中台：这一轮结束或被停掉时，中台可能跟着一起结束，通道也会断。` +
        `要重启：装了登录服务的运行 agent-autoloop service install；用「启动」文件夹的，结束 ${path.join(HOME, "up.pid")} 里记着的进程，十秒后会自动用新代码拉起；都没有的，请本人在自己的登录会话里启动。`,
    );
  const config = readConfig();
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const unlock = lock();
  // Plugins run in this process, and an `error` event or a promise nobody handled is theirs to answer for, not the hub's.
  // Everything that matters is in transactions, so the rest can carry on.
  const stray = log("up");
  process.on("uncaughtException", (error) => stray(`stray error: ${error?.stack ?? error}`));
  process.on("unhandledRejection", (error) => stray(`stray error: ${(error as Error)?.stack ?? error}`));
  // Except losing where the log goes: writing that down fails the same way, for ever. It stops, and a service brings it back.
  for (const output of [process.stdout, process.stderr]) output.on("error", () => process.exit(1));
  const stop = new AbortController();
  const jobs: Promise<unknown>[] = [];
  let close = () => {};
  if (config.hub) {
    loadSecrets();
    const { host, port } = parseListen(config.hub.listen);
    process.env.AGENT_AUTOLOOP_PUBLIC_URL = config.hub.publicUrl ?? `http://${config.hub.listen}`;
    const { serve } = await import("./http.ts");
    const say = log("hub");
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
      say(`${host} 不是本机回环地址，中台会向这个地址所在的网络开放；前面要有 HTTPS 反向代理`);
    }
    const server = serve(port, host, { commit: commitOf() });
    server.on("listening", () => say(`listening on ${config.hub!.listen}`));
    server.on("error", (error) => {
      say(cantListen(error));
      process.exit(1);
    });
    close = () => {
      server.close();
      server.closeAllConnections();
    };
  }
  if (config.worker) {
    const { key, name, capacity, unreachable } = config.worker;
    const say = log("worker");
    const worker = createWorker({ hub: hubClient(config.url, key), name, capacity, unreachable, log: say });
    jobs.push(keepRunning(say, () => worker.run(stop.signal), stop.signal));
  }
  for (const [id, channel] of Object.entries(config.channels ?? {})) {
    jobs.push(keepChannelRunning(id, channel, config.url, stop.signal));
  }
  const finish = () => {
    stop.abort();
    close();
    unlock();
    process.exit(0);
  };
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  await Promise.all(jobs);
}
