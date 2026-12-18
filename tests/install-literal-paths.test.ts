// Brackets in an install folder make a repository or config check throw, or find a different installation.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { powershell, psQuote } from "../host/command.ts";

test(
  "the Windows installer checks the exact repository and config paths",
  { skip: process.platform !== "win32" },
  (t) => {
    // Exercise only the three path checks. Never run the installer.
    const script = readFileSync(new URL("../install.ps1", import.meta.url), "utf8");
    const checks =
      script.match(/Test-Path(?: -LiteralPath)? \(Join-Path (?:\$app '\.git'|\$installRoot 'config\.json')\)/g) ?? [];
    assert.equal(checks.length, 3);

    const scratch = mkdtempSync(join(tmpdir(), "agent-autoloop-paths-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const repo = join(scratch, "[win-dev]");
    const configured = join(scratch, "[prod]");
    const missing = join(scratch, "[ab]");
    mkdirSync(join(repo, "app", ".git"), { recursive: true });
    mkdirSync(configured);
    writeFileSync(join(configured, "config.json"), "{}");
    // A wildcard search for [ab] would find both files under a.
    mkdirSync(join(scratch, "a", "app", ".git"), { recursive: true });
    writeFileSync(join(scratch, "a", "config.json"), "{}");

    const results = powershell(`
      foreach ($installRoot in ${[repo, configured, missing].map(psQuote).join(", ")}) {
        $app = Join-Path $installRoot 'app'
        try { @(${checks.join("\n")}) -join ',' } catch { $_.FullyQualifiedErrorId }
      }
    `);
    assert.deepEqual(results.split(/\r?\n/), ["True,True,False", "False,False,True", "False,False,False"]);
  },
);
