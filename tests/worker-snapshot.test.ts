// Failure modes: a large output is cut inside UTF-8 characters, producing replacement glyphs, or its head and tail are
// joined without saying that the bytes between them were omitted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { snapshot } from "../worker/worker.ts";

test("a large output snapshot keeps UTF-8 boundaries and marks omitted bytes", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-autoloop-snapshot-"));
  try {
    const file = join(directory, "stdout.log");
    const head = 64 * 1024;
    const tail = 1024 * 1024;
    const content = Buffer.concat([
      Buffer.alloc(head - 1, "a"),
      Buffer.from("中"),
      Buffer.alloc(17, "b"),
      Buffer.from("文"),
      Buffer.alloc(tail - 2, "z"),
    ]);
    writeFileSync(file, content);

    const text = snapshot(file);
    assert.doesNotMatch(text, /�/);
    assert.match(text, /\[20 bytes omitted\]/);
    assert.ok(text.startsWith("a".repeat(100)));
    assert.ok(text.endsWith("z".repeat(100)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
