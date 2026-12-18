// After Set-Location the installer can put the program in a different directory from the CLI's configuration.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

test(
  "the Windows installer resolves a custom home from the same location as the CLI",
  {
    skip: process.platform !== "win32",
  },
  () => {
    // Take just the path expression. Neither the install script nor init should run in this test.
    const source = readFileSync(new URL("../install.ps1", import.meta.url), "utf8");
    const path = source.match(/^\$installRoot = if \(\$env:AGENT_AUTOLOOP_HOME\) \{ ([^{};\r\n]+) \} else /m)?.[1];
    assert.ok(path);
    const code = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Set-Location -LiteralPath tests
    $want = Join-Path (Get-Location) 'demo'
    foreach ($arg in '.\\demo', $want) {
      $env:AGENT_AUTOLOOP_HOME = $arg
      $root = ${path}
      $cli = & $env:CHECK_NODE -e "import('../host/home.ts').then(x=>console.log(x.HOME))"
      if ($LASTEXITCODE -ne 0) { exit 1 }
      "absolute=$([IO.Path]::IsPathRooted($arg)) installerAtCwd=$($root -eq $want) cliAtCwd=$($cli -eq $want)"
    }
  `;
    const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", code], {
      cwd: resolve(import.meta.dirname, ".."),
      env: { ...process.env, CHECK_NODE: process.execPath },
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      "absolute=False installerAtCwd=True cliAtCwd=True",
      "absolute=True installerAtCwd=True cliAtCwd=True",
    ]);
  },
);
