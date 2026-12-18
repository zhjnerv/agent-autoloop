// Lightweight conditional-request (ETag / 304 Not Modified) cache for GitHub REST GET calls via `gh api -i`.
// GitHub guarantees 304 Not Modified does not consume primary rate-limit quota, letting polling run frequently
// across concurrent deliveries without hitting the 5,000/hr user limit.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_ENTRIES = 600;

export type CachedResponse = { etag: string; body: string; at: number };
export type ParsedHttp = { status: number; headers: Map<string, string>; body: string };

/** Parse `gh api -i` stdout when HTTP headers are present; returns null for plain JSON (e.g. test shims). */
export function parseIncludedHttp(raw: string): ParsedHttp | null {
  if (!raw.startsWith("HTTP/")) return null;
  const sep = raw.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const split = raw.indexOf(sep);
  const head = split >= 0 ? raw.slice(0, split) : raw;
  const body = split >= 0 ? raw.slice(split + sep.length) : "";
  const lines = head.split(/\r?\n/);
  const statusMatch = /^HTTP\/\S+\s+(\d{3})\b/.exec(lines[0] ?? "");
  if (!statusMatch) return null;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(statusMatch[1]), headers, body };
}

export function defaultCacheDir() {
  return process.env.AGENT_AUTOLOOP_GH_CACHE ?? join(homedir(), ".cache/agent-autoloop-gh-etag");
}

function keyPath(dir: string, key: string) {
  const hash = createHash("sha256").update(key).digest("hex");
  return join(dir, `${hash}.json`);
}

export function readCached(key: string, dir = defaultCacheDir()): CachedResponse | null {
  if (!dir) return null;
  try {
    const data = JSON.parse(readFileSync(keyPath(dir, key), "utf8"));
    if (typeof data?.etag === "string" && typeof data?.body === "string") return data as CachedResponse;
  } catch {
    /* cache miss or corrupt entry */
  }
  return null;
}

export function writeCached(key: string, etag: string, body: string, dir = defaultCacheDir()) {
  if (!dir || !etag) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = keyPath(dir, key);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ etag, body, at: Date.now() }), { mode: 0o600 });
    try {
      renameSync(tmp, target);
    } catch {
      rmSync(tmp, { force: true });
      return;
    }
    const files = readdirSync(dir);
    if (files.length > MAX_ENTRIES) {
      const oldest = files
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const p = join(dir, f);
          try {
            return { p, mtime: statSync(p).mtimeMs };
          } catch {
            return { p, mtime: 0 };
          }
        })
        .sort((a, b) => a.mtime - b.mtime);
      for (const item of oldest.slice(0, Math.max(0, oldest.length - Math.floor(MAX_ENTRIES * 0.7)))) {
        rmSync(item.p, { force: true });
      }
    }
  } catch {
    /* caching is strictly best-effort */
  }
}
