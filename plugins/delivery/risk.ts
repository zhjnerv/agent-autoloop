// A worker-owned classifier may replace path-only routing. It never runs from the project or receives a checkout.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { git, matches, type Settings } from "./project.ts";

type Risk = { risk: "low" | "high" | "unknown"; reason: string };
const unknown: Risk = { risk: "unknown", reason: "无法完整分析改动或本地风险程序未返回有效结果" };
const limit = 8 * 1024 * 1024;
const absent = (oid: string) => /^0+$/.test(oid);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Preserve leading/trailing spaces and line numbers. Use object ids, never paths or filters supplied by a branch.
function readBlobs(bare: string, ids: string[]) {
  const batch = execFileSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
    cwd: bare,
    input: ids.join("\n") + "\n",
    timeout: 10000,
    maxBuffer: limit,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let at = 0;
  const blobs = new Map<string, Buffer>();
  for (const id of ids) {
    const end = batch.indexOf(10, at);
    const [oid, kind, size] = batch.toString("ascii", at, end).split(" ");
    const stop = end + 1 + Number(size);
    if (end < 0 || oid !== id || kind !== "blob" || batch[stop] !== 10) throw new Error("incomplete blob");
    blobs.set(id, batch.subarray(end + 1, stop));
    at = stop + 1;
  }
  return (id: string) => (absent(id) ? null : blobs.get(id)!);
}

function raster(path: string, b: Buffer) {
  if (/\.png$/i.test(path)) return b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (/\.jpe?g$/i.test(path)) return b.subarray(0, 3).toString("hex") === "ffd8ff";
  if (/\.gif$/i.test(path)) return /^GIF8[79]a/.test(b.toString("latin1", 0, 6));
  return /\.webp$/i.test(path) && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP";
}

function readChanges(bare: string, main: string, head: string, config: Settings) {
  // Git emits raw records and patches in the same order. Pair them without interpreting quoted patch filenames.
  const diff = git(
    bare,
    "--no-replace-objects",
    "diff",
    "--raw",
    "--no-abbrev",
    "-z",
    "--patch",
    "--no-color",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "-U0",
    main,
    head,
    "--",
  );
  const sep = diff.indexOf("\0\0");
  const fields = diff.slice(0, sep).split("\0");
  const patches = diff
    .slice(sep + 2)
    .split(/^diff --git /m)
    .slice(1);
  if (sep < 0 || fields.length !== 2 * patches.length || patches.length > 128) throw new Error("unsupported diff");
  const files = patches.map((patch, i) => {
    const path = fields[i * 2 + 1];
    const record = /^:(000000|100644|100755) (000000|100644|100755) ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) [AMD]$/.exec(
      fields[i * 2],
    );
    if (!record || !path || /[\x00-\x1f\ufffd]/.test(path)) throw new Error("unsupported entry");
    const [, oldMode, newMode, oldId, newId] = record;
    if (oldMode !== newMode && oldMode !== "000000" && newMode !== "000000") throw new Error("file mode changed");
    return { path, oldId, newId, patch };
  });
  const blob = readBlobs(bare, [
    ...new Set(files.flatMap(({ oldId, newId }) => [oldId, newId]).filter((id) => !absent(id))),
  ]);
  return files.map(({ path, oldId, newId, patch }) => {
    const old = blob(oldId),
      next = blob(newId);
    const file = { path, sensitive: matches(path, config.review.xhigh) };
    if ((!old || raster(path, old)) && (!next || raster(path, next)))
      return { ...file, binary: true, before: null, after: null, hunks: [] };
    const hunks = Array.from(patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), ([, a, b, c, d]) => ({
      oldStart: Number(a),
      oldCount: Number(b ?? 1),
      newStart: Number(c),
      newCount: Number(d ?? 1),
    }));
    if (old?.includes(0) || next?.includes(0) || (!hunks.length && (old?.length || next?.length)))
      throw new Error("unsupported contents");
    return {
      ...file,
      before: old === null ? null : decoder.decode(old),
      after: next === null ? null : decoder.decode(next),
      hunks,
    };
  });
}

export function classifyRisk(bare: string, main: string, head: string, config: Settings, command: string): Risk {
  try {
    const program = command.startsWith("~/") ? join(homedir(), command.slice(2)) : command;
    if (!isAbsolute(program)) return unknown;
    const input = JSON.stringify({ repo: config.repo, changes: readChanges(bare, main, head, config) });
    if (Buffer.byteLength(input) > limit) return unknown;
    const output = execFileSync(program, [], {
      cwd: dirname(program),
      env: { PATH: process.env.PATH },
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 8000,
      killSignal: "SIGKILL",
      maxBuffer: 16384,
    });
    const result = JSON.parse(output);
    if (
      !["low", "high", "unknown"].includes(result?.risk) ||
      typeof result.reason !== "string" ||
      !result.reason.trim() ||
      result.reason.length > 500
    )
      return unknown;
    return { risk: result.risk, reason: result.reason };
  } catch {
    // Neither a partial diff nor a classifier failure may grant an exemption. Do not leak its input or stderr.
    return unknown;
  }
}
