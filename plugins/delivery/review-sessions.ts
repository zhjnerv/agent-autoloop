// Per-PR Codex review session persistence on the local delivery host: keeps a stable snapshot directory and thread ID
// for high-risk PRs so a follow-up fix recheck resumes the exact same reviewer session instead of starting cold.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STALE_MS = 7 * 24 * 60 * 60_000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SavedSession = {
  sessionId: string;
  model: string;
  effort: string;
  snapshotDir: string;
};

type Meta = {
  updatedAt: number;
  sessions: Record<string, SavedSession>;
};

export function defaultSessionDir() {
  return process.env.AGENT_AUTOLOOP_REVIEW_SESSIONS ?? join(homedir(), ".cache/agent-autoloop-review-sessions");
}

function prRoot(repo: string, number: number, dir = defaultSessionDir()) {
  const safe = repo.toLowerCase().replace(/[^a-z0-9._-]+/g, "--");
  return join(dir, `${safe}--pr-${number}`);
}

export function reviewSlotDir(repo: string, number: number, slot: string, dir = defaultSessionDir()) {
  return join(prRoot(repo, number, dir), slot);
}

function readMeta(root: string): Meta {
  try {
    const raw = JSON.parse(readFileSync(join(root, "meta.json"), "utf8"));
    if (raw && typeof raw === "object" && raw.sessions && typeof raw.sessions === "object") {
      return { updatedAt: Number(raw.updatedAt) || 0, sessions: raw.sessions as Record<string, SavedSession> };
    }
  } catch {
    /* missing or corrupt metadata */
  }
  return { updatedAt: 0, sessions: {} };
}

function writeMeta(root: string, meta: Meta) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = join(root, "meta.json");
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
  try {
    renameSync(tmp, target);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export function readReviewSession(
  repo: string,
  number: number,
  slot: string,
  dir = defaultSessionDir(),
): SavedSession | null {
  if (!dir) return null;
  const entry = readMeta(prRoot(repo, number, dir)).sessions[slot];
  if (
    !entry ||
    typeof entry.sessionId !== "string" ||
    !SESSION_ID.test(entry.sessionId) ||
    typeof entry.model !== "string" ||
    typeof entry.snapshotDir !== "string" ||
    !existsSync(entry.snapshotDir)
  ) {
    return null;
  }
  return entry;
}

export function saveReviewSession(
  repo: string,
  number: number,
  slot: string,
  entry: SavedSession,
  dir = defaultSessionDir(),
) {
  if (!dir || !SESSION_ID.test(entry.sessionId)) return;
  try {
    const root = prRoot(repo, number, dir);
    const meta = readMeta(root);
    meta.updatedAt = Date.now();
    meta.sessions[slot] = entry;
    writeMeta(root, meta);
    pruneStaleSessions(dir, meta.updatedAt);
  } catch {
    /* session persistence is best-effort; a fresh review still works */
  }
}

export function clearReviewSlot(repo: string, number: number, slot: string, dir = defaultSessionDir()) {
  if (!dir) return;
  try {
    const root = prRoot(repo, number, dir);
    const meta = readMeta(root);
    if (!meta.sessions[slot]) return;
    delete meta.sessions[slot];
    meta.updatedAt = Date.now();
    writeMeta(root, meta);
  } catch {
    /* best-effort cleanup */
  }
}

export function cleanupReviewSession(repo: string, number: number, dir = defaultSessionDir()) {
  if (!dir) return;
  try {
    rmSync(prRoot(repo, number, dir), { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

export function pruneStaleSessions(dir = defaultSessionDir(), now = Date.now()) {
  if (!dir || !existsSync(dir)) return;
  try {
    for (const name of readdirSync(dir)) {
      const entry = join(dir, name);
      try {
        const meta = readMeta(entry);
        const age = now - (meta.updatedAt || statSync(entry).mtimeMs);
        if (age > STALE_MS) rmSync(entry, { recursive: true, force: true });
      } catch {
        /* ignore concurrent removal */
      }
    }
  } catch {
    /* best-effort prune */
  }
}

export function prepareSnapshotDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ["changes.txt", "review.json", "main", "changed"]) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}
