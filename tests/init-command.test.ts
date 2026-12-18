// `init --command` turning what a person typed into the command line in rules.json. Failure modes: a quoted path with a
// space in it is cut at the space, quotes and all, and installs without a word, to fail only when a rule first runs; a
// relative path is found while installing but not when the rule starts in its own folder; a quote left open is taken as part
// of a word; a program that isn't there installs as if it were, and every run of every rule then fails, and so does one only
// a terminal's shell finds, since rules run through a login shell. Run the real program in a home of its own; no service,
// hub or Agent is started.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { commandLine } from "../host/command.ts";

const program = join(import.meta.dirname, "..", "bin", "agent-autoloop.ts");
const dir = mkdtempSync(join(tmpdir(), "agent-autoloop-init-command-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let homes = 0;
function init(command: string, env: NodeJS.ProcessEnv = {}, cwd?: string) {
  const home = join(dir, `home-${++homes}`);
  const ran = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", program, "init", "--command", command, "--no-service"],
    { cwd, env: { ...process.env, ...env, AGENT_AUTOLOOP_HOME: home }, encoding: "utf8", timeout: 60_000 },
  );
  return { code: ran.status, stderr: ran.stderr, home };
}

test("a quoted path with a space in it stays one word, without its quotes", () => {
  const folder = join(dir, "a folder with a space");
  mkdirSync(folder);
  const script = join(folder, "agent.mjs");
  writeFileSync(script, "console.log(process.argv.at(-1));\n");
  const ran = init(`node "${script}" '{prompt}'`);
  assert.equal(ran.code, 0, ran.stderr);
  const rules = JSON.parse(readFileSync(join(ran.home, "rules.json"), "utf8"));
  assert.deepEqual(rules.agents.agent.command, ["node", script, "{prompt}"]);
});

test("a relative agent path keeps working when a rule starts in its own folder", () => {
  const folder = join(dir, "relative-agent");
  mkdirSync(folder);
  const entry = join(folder, "agent.mjs");
  writeFileSync(entry, "console.log(process.argv.at(-1));\n");
  const script = join(folder, process.platform === "win32" ? "agent.cmd" : "agent");
  writeFileSync(
    script,
    process.platform === "win32"
      ? `@"${process.execPath}" "%~dp0\\agent.mjs" %*\n`
      : `#!${process.execPath}\nimport "./agent.mjs";\n`,
    { mode: 0o755 },
  );
  const ran = init(`./${process.platform === "win32" ? "agent.cmd" : "agent"} '{prompt}'`, {}, folder);
  assert.equal(ran.code, 0, ran.stderr);
  const rules = JSON.parse(readFileSync(join(ran.home, "rules.json"), "utf8"));
  assert.equal(realpathSync(rules.agents.agent.command[0]), realpathSync(script));
  const [agent, args] = commandLine(rules.agents.agent.command);
  const firstRun = spawnSync(agent, args, { cwd: join(ran.home, "try"), encoding: "utf8" });
  assert.equal(firstRun.status, 0, firstRun.error?.message ?? firstRun.stderr);
});

test("a quote left open stops it and installs nothing", () => {
  const ran = init(`node "/somewhere/agent.mjs {prompt}`);
  assert.equal(ran.code, 1);
  assert.match(ran.stderr, /引号/);
  assert.equal(existsSync(join(ran.home, "config.json")), false);
});

test("a program that isn't there stops it and installs nothing", () => {
  for (const missing of ["definitely-not-a-program-xyz {prompt}", `"${join(dir, "nowhere", "agent")}" {prompt}`]) {
    const ran = init(missing);
    assert.equal(ran.code, 1);
    assert.match(ran.stderr, /找不到/);
    assert.equal(existsSync(join(ran.home, "config.json")), false);
    assert.equal(existsSync(join(ran.home, "rules.json")), false);
  }
});

test("a program only a terminal's shell finds stops it", { skip: process.platform === "win32" }, () => {
  const folder = join(dir, "terminal");
  mkdirSync(folder);
  writeFileSync(join(folder, "terminal-agent"), "", { mode: 0o755 });
  // A login shell that isn't interactive skips ~/.zshrc, which is where this one's folder is put on PATH.
  const shell = join(folder, "shell.sh");
  writeFileSync(shell, `#!/bin/sh\n[ "$1 $2" = "+m -ic" ] || exit 1\nprintf '%s\\n' "${folder}"\n`, { mode: 0o755 });
  const ran = init("terminal-agent {prompt}", { SHELL: shell });
  assert.equal(ran.code, 1);
  assert.match(ran.stderr, /找不到 terminal-agent/);
  assert.equal(existsSync(join(ran.home, "rules.json")), false);
});
