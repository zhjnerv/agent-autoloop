// Per-repository advisory merge lock on the local host: lets multiple PRs review, run initial checks, and wait for
// Ship concurrently, while serializing only the brief final sync -> check -> merge gate for the same repository.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const STALE_MS = 40 * 60_000;
const RETRY_MS = 500;

// Windows refuses to make a folder at a path whose old folder another waiter is still looking at as it is removed:
// that path is taken for the moment, the same as one that exists.
const taken = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EEXIST" || (process.platform === "win32" && code === "EPERM");
};

type Owner = { pid?: number; at?: number; token?: string };

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerOf(ownerFile: string): Owner | undefined {
  try {
    return JSON.parse(readFileSync(ownerFile, "utf8")) as Owner;
  } catch {
    return undefined;
  }
}

function isStale(lockDir: string, ownerFile: string, now: number): boolean {
  const info = ownerOf(ownerFile);
  if (info) {
    if (typeof info.at === "number" && now - info.at > STALE_MS) return true;
    if (typeof info.pid === "number" && !alive(info.pid)) return true;
    return false;
  }
  try {
    // Lock directory created without a readable owner file (e.g. abrupt crash before writeFileSync).
    return now - statSync(lockDir).mtimeMs > 10_000;
  } catch {
    return false;
  }
}

// Judging a lock stale and removing it are two steps, so two waiters doing both at once could remove the lock one of them
// has just taken. Only the waiter holding the guard does them, so the one it removes is the stale one it judged.
function reclaim(lockDir: string, ownerFile: string): boolean {
  const guard = `${lockDir}.reclaim`;
  try {
    mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if (!taken(error)) throw error;
    // Nobody holds the guard for longer than a few calls; one this old was left by a waiter that died holding it.
    try {
      if (Date.now() - statSync(guard).mtimeMs > 10_000) rmSync(guard, { recursive: true, force: true });
    } catch {}
    return false;
  }
  try {
    if (!isStale(lockDir, ownerFile, Date.now())) return false;
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
}

export function createMergeLock(repo: string, root = join(homedir(), ".cache/agent-autoloop-delivery-locks")) {
  const safe = repo.toLowerCase().replace(/[^a-z0-9._-]+/g, "--");
  const lockDir = join(root, `${safe}.lock`);
  const ownerFile = join(lockDir, "owner.json");
  return async <T>(fn: () => Promise<T>, signal?: { deadline?: number }): Promise<T> => {
    mkdirSync(root, { recursive: true });
    const token = randomUUID();
    let acquired = false;
    while (!acquired) {
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { mode: 0o600 });
        acquired = true;
      } catch (error) {
        if (!taken(error)) throw error;
        if (isStale(lockDir, ownerFile, Date.now()) && reclaim(lockDir, ownerFile)) continue;
        if (signal?.deadline && Date.now() > signal.deadline) {
          throw new Error("等待同仓库合并队列超时，稍后重试");
        }
        await setTimeout(RETRY_MS);
      }
    }
    try {
      return await fn();
    } finally {
      // A timed-out owner may finish after another process reclaimed its lock.
      if (ownerOf(ownerFile)?.token === token) rmSync(lockDir, { recursive: true, force: true });
    }
  };
}
