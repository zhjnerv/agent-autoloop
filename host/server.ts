// What the kernel's doors need from this machine: the clock, a timer for the next deadline, long polls to wake, the
// rules file to watch, the log as a stream and the webhook plugins.
import { realpathSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { RULES_FILE } from "./home.ts";
import { loadPlugin } from "./plugins.ts";
import * as hub from "./runtime.ts";
import { AuthError, InputError, NotFound } from "../kernel/errors.ts";
import { createHandler } from "../kernel/http.ts";

/** Past this setTimeout fires at once. */
const LONGEST_TIMER = 2147483647;
const TICK_RETRY = 5_000;
/** Quiet time after the last change to the rules file before it is read. */
const RULES_SETTLE = 300;

function logStream(after: number, signal: AbortSignal, key: string) {
  let position = after;
  let unsubscribe = () => {};
  let stop = () => {};
  const detach = () => {
    unsubscribe();
    signal.removeEventListener("abort", stop);
  };
  let send = () => {};
  let stopped = false;
  return new ReadableStream({
    start(controller) {
      stop = () => {
        if (stopped) return;
        stopped = true;
        detach();
        controller.close();
      };
      send = () => {
        if (stopped) return;
        if (!hub.whose("owner", key)) return stop();
        if (controller.desiredSize! <= 0) return;
        for (const fact of hub.logAfter(position, 1)) {
          position = fact.seq;
          const message = `id: ${fact.seq}\nevent: fact\ndata: ${JSON.stringify(fact)}\n\n`;
          controller.enqueue(new TextEncoder().encode(message));
        }
      };
      unsubscribe = hub.onChange(send);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    },
    pull() {
      send();
    },
    cancel() {
      stopped = true;
      detach();
    },
  });
}

async function adaptWebhook(source: string, headers: Headers, body: string) {
  const adapter = hub.rules.sources[source]?.adapter;
  if (!adapter || !/^[a-z][a-z0-9-]*$/.test(adapter)) throw new NotFound("这个来源不收 Webhook");
  const translate = await loadPlugin(adapter, "source");
  const secret = process.env[`AGENT_AUTOLOOP_SECRET_${source.toUpperCase().replaceAll("-", "_")}`] ?? "";
  let events: unknown;
  try {
    events = translate({ headers: Object.fromEntries(headers), body, secret });
  } catch (error) {
    // Throwing is how an adapter refuses a request, whatever it says. Only a body it couldn't parse, which it can tell
    // after checking the signature, is the sender's mistake rather than a refusal.
    if (error instanceof SyntaxError) throw new InputError("Webhook 不是 JSON");
    throw new AuthError("验签没过");
  }
  if (!Array.isArray(events)) {
    // An async plugin is outside this contract. Observe its rejection so reporting that contract error cannot also become
    // an unhandled rejection that takes down the hub.
    if (events && typeof events === "object" && "then" in events) void Promise.resolve(events).catch(() => {});
    throw new Error(`来源插件 ${adapter} 没有返回事件数组`);
  }
  return events;
}

export function makeHandler(commit = "dev") {
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let retryAt: number | undefined;
  const waiting = new Set<{ until: number; done: () => void }>();
  const wake = () => {
    for (const waiter of [...waiting]) waiter.done();
  };
  const fire = () => {
    try {
      hub.tick();
      retryAt = undefined;
    } catch (error) {
      // Another process holding the database too long, say. Nobody is there to catch it, and what it brought is still due.
      console.error(error);
      retryAt = Date.now() + TICK_RETRY;
    }
    wake();
    arm();
  };
  const arm = () => {
    clearTimeout(timer);
    if (closed) return;
    const due = hub.one<{ at: number }>(
      "SELECT MIN(json_extract(data, '$.at')) AS at FROM projections WHERE collection='due'",
    );
    // Whatever the failed tick left is overdue, so it would go at once; and nothing else coming along may lose the retry.
    const next = retryAt ?? Math.min(due?.at ?? Infinity, ...[...waiting].map((waiter) => waiter.until));
    if (!Number.isFinite(next)) return;
    timer = setTimeout(fire, Math.max(0, Math.min(LONGEST_TIMER, next - Date.now())));
  };
  const unlisten = hub.onChange((type, facts) => {
    // Being seen wakes nobody, unless it changed a card.
    const justSeen = type === "heartbeat" || type === "channelSeen";
    if (!justSeen || facts.some((fact) => fact.changes.some((change) => change.table === "cards"))) wake();
    arm();
  });
  // git pull and most editors empty the file and then fill it, each a change the watcher sees; read at once, the empty
  // file is told as rules written wrong and the card closed a moment later. A real mistake is still told, just later.
  let settle: NodeJS.Timeout | undefined;
  // libuv 1.52 (Node 24.16+) on Windows asserts and exits on the first change in a folder named through an 8.3 short name.
  const watcher = watch(realpathSync.native(dirname(RULES_FILE)), (_event, file) => {
    // A watcher may know that something changed and not which file: that may be the rules.
    if (file !== null && file !== basename(RULES_FILE)) return;
    clearTimeout(settle);
    settle = setTimeout(fire, RULES_SETTLE);
  });
  const handle = createHandler({
    commit,
    now: Date.now,
    view: hub.getView,
    environment: hub.environment,
    dispatch: hub.execute,
    state: hub.stateOf,
    ruleRuns: hub.runsOfRule,
    skipped: hub.skipped,
    why: hub.why,
    card: hub.cardByToken,
    wait(until, signal) {
      return new Promise((resolve) => {
        const waiter = {
          until,
          done() {
            waiting.delete(waiter);
            signal.removeEventListener("abort", waiter.done);
            resolve();
          },
        };
        waiting.add(waiter);
        signal.addEventListener("abort", waiter.done, { once: true });
        if (signal.aborted) waiter.done();
        arm();
      });
    },
    stream: logStream,
    adapt: adaptWebhook,
  });
  fire();
  return {
    handle,
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(settle);
      watcher.close();
      unlisten();
      wake();
    },
  };
}
