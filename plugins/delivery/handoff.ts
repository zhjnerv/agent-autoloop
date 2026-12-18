import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DeliveryIO } from "./delivery.ts";
import { question } from "./input.ts";

const retryKey = "delivery-retry";
const retryInterval = 60_000;
/** How long a returned change waits for its agent to take it up (read the result, re-deliver or push) before the owner hears. */
const acknowledgeWithin = 30 * 60_000;
type Label = { name: string };
type Status = { state: string; description: string; created_at: string };
type Timer = { key: string; about?: string; at?: string };
type RetryState = {
  head: string;
  github: number;
  execution: number;
  checkAfter?: number;
  checkRerun?: DeliveryIO["checkRerun"];
  askedAt?: number;
};

export const hasLabel = (issue: { labels: Label[] }, name: string) => issue.labels.some((label) => label.name === name);

export function unattendedFailure(labels: Label[], last: Status | undefined, now = Date.now()) {
  return (
    hasLabel({ labels }, "deliver-attended") &&
    !hasLabel({ labels }, "deliver") &&
    last?.state === "failure" &&
    now - Date.parse(last.created_at) >= acknowledgeWithin
  );
}

function retryState(timers: Timer[], askedAt?: number): RetryState | undefined {
  const saved = timers.find((timer) => timer.key === retryKey)?.about;
  if (!saved) return;
  const previous: RetryState = JSON.parse(saved);
  if (askedAt !== undefined && (previous.askedAt === undefined || askedAt > previous.askedAt)) {
    previous.askedAt = askedAt;
    delete previous.checkRerun;
  }
  return previous;
}

type Kept = Pick<DeliveryIO, "checkRecovery" | "checkRerun" | "askedAt">;
/**
 * Takes up a handoff where its last round left it: when it was asked for, the check it restarted, and when it began. Returns
 * the commit it was on. A round a timer wakes holds only the timer's event, so the ask's time comes from the round before.
 */
export function resumeHandoff(timers: Timer[], io: Kept) {
  const previous = retryState(timers, io.askedAt);
  const head = previous?.head ?? "";
  if (previous?.askedAt !== undefined) io.askedAt = previous.askedAt;
  if (previous?.checkAfter !== undefined) io.checkRecovery = { head, after: previous.checkAfter };
  if (previous?.checkRerun) io.checkRerun = previous.checkRerun;
  return head;
}

function carried(timers: Timer[], head: string, kept: Kept = {}) {
  const previous = retryState(timers, kept.askedAt);
  const count: RetryState = previous?.head === head ? previous : { head, github: 0, execution: 0 };
  if (kept.checkRecovery?.head === head) count.checkAfter = kept.checkRecovery.after;
  if (kept.checkRerun?.head === head) count.checkRerun = kept.checkRerun;
  if (kept.askedAt !== undefined) count.askedAt = kept.askedAt;
  return count;
}

/** A full check still going isn't a failed try: look again in a minute with the counts as they were. */
export function waitHandoff(timers: Timer[], head: string, now = Date.now(), kept?: Kept) {
  return {
    key: retryKey,
    at: new Date(now + retryInterval).toISOString(),
    about: JSON.stringify(carried(timers, head, kept)),
  };
}

export function retryHandoff(
  timers: Timer[],
  head: string,
  hiccup: boolean,
  now = Date.now(),
  canReturn = true,
  kept?: Kept,
) {
  const count = carried(timers, head, kept);
  const kind = hiccup ? "github" : "execution";
  const limit = hiccup ? 60 : 5;
  count[kind] = Math.min(count[kind] + 1, limit);
  if (count[kind] === limit && canReturn) return null;
  return { key: retryKey, at: new Date(now + retryInterval).toISOString(), about: JSON.stringify(count) };
}

export function runHook(program: string, data: object, timeout: number) {
  const executable = program.startsWith("~/") ? join(homedir(), program.slice(2)) : program;
  execFileSync(executable, [], { input: JSON.stringify(data), stdio: ["pipe", "ignore", "pipe"], timeout });
}

const matter = (text: string) => {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^[^a-z0-9]+/, "");
  if (clean.length <= 64) return clean;
  return `${clean.slice(0, 51)}.${createHash("sha256").update(clean).digest("hex").slice(0, 12)}`;
};

export function tellReturn(
  program: string,
  repo: string,
  pr: { number: number; title: string },
  head: string,
  reason: string,
  stamp?: string | number,
) {
  const { number, title } = pr;
  const suffix = stamp !== undefined && stamp !== "" ? `.${stamp}` : "";
  const key = matter(`${repo.replace("/", ".")}.${number}.${head.slice(0, 12)}${suffix}`);
  const url = `https://github.com/${repo}/pull/${number}`;
  const text = [...question({ number, title: "", body: reason, html_url: url }).text].slice(0, 300).join("");
  const lead = `${repo} 的「${title}」被上线流程退回半小时了，交它的 Agent 一直没回来处理，需要你安排人接手。`;
  runHook(program, { key, text: `${lead}\n退回原因：${text}\n${url}` }, 60_000);
}

export function tellQuestion(program: string, repo: string, issue: Parameters<typeof question>[0]) {
  const { text, title } = question(issue);
  const key = matter(`ask.${repo.replace("/", ".")}.${issue.number}`);
  const body = text === issue.html_url ? "" : `${[...text].slice(0, 600).join("")}\n`;
  runHook(program, { key, text: `云端有件事需要你决定。\n${title}\n${body}${issue.html_url}` }, 60_000);
}
