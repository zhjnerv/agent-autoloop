// Codex: the user's own, installed and signed in by them. A run is a `codex exec` in the background; its thread is kept
// on disk, so a retry or an answer can go on in it, and the link opens it in the app.
import { execFileSync } from "node:child_process";
import { readdirSync, readlinkSync, statSync } from "node:fs";
import path from "node:path";
import { commandLine, powershell, psQuote } from "../../host/command.ts";
import { findProgram, tail, type Adapter } from "../../worker/agents.ts";

const SANDBOX = { read: "read-only", edit: "workspace-write", full: "danger-full-access" };

/** The Codex the desktop app installs, for those without one of their own. */
export function inTheApp() {
  const mac = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
  ];
  // The Windows installer puts codex.exe in %LOCALAPPDATA%\OpenAI\Codex\bin\<id>; an update adds a new <id> beside the
  // old one and deletes the old one, leaving PATH naming the folder it deleted. So read that folder for the newest
  // codex.exe rather than one path an update rewrites: on 2026-11-20 and 2026-11-21 both morning rules failed with
  // 找不到 codex while the program sat in the folder beside the one PATH named.
  const local = process.env.LOCALAPPDATA;
  if (!local) return mac;
  const root = path.join(local, "OpenAI", "Codex", "bin");
  // An update is emptying these folders while this runs, so each is read on its own and one that has gone is left out:
  // a throw here reaches the round as whichever path vanished rather than as 找不到 codex.
  const copied = folders(root).map((folder) => path.join(root, folder, "codex.exe"));
  const found: { file: string; at: number }[] = [];
  // The copies first: of two as new as each other, the one outside the package is the one known to start from here.
  for (const file of [...copied, ...inThePackage(local)]) {
    try {
      found.push({ file, at: statSync(file).mtimeMs });
    } catch {
      // A folder holding another of the app's programs, or one this update is still emptying.
    }
  }
  return [...found.sort((a, b) => b.at - a.at).map((codex) => codex.file), ...mac];
}

/** The folders in one, or none: no Codex desktop install, or something this account can't read as a folder. */
function folders(at: string) {
  try {
    return readdirSync(at, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * The codex.exe inside the app's Microsoft Store package. An app that runs that one where it is stops copying it out,
 * and the last copy stays in bin\<id> looking like the newest: on 2026-12-12 a machine whose app was running codex
 * 0.177 from its package was started on the 0.167 copied out on 2026-11-10, which didn't know the model its
 * config had moved to.
 *
 * Only an elevated administrator can list %ProgramFiles%\WindowsApps, and the package's folder is named for a version
 * that changes with every update. What any account can read is the folder Windows keeps per package under
 * %LOCALAPPDATA%\Microsoft\WindowsApps: a link for each command the package declares, each naming a program inside it,
 * wherever the package is installed.
 */
function inThePackage(local: string) {
  const aliases = path.join(local, "Microsoft", "WindowsApps");
  const programs = new Set<string>();
  for (const family of folders(aliases)) {
    if (!family.startsWith("OpenAI.Codex_")) continue;
    let links: string[] = [];
    try {
      links = readdirSync(path.join(aliases, family));
    } catch {
      // Windows is rewriting the package's links: an update is under way.
    }
    for (const link of links) {
      try {
        let folder = readlinkSync(path.join(aliases, family, link));
        while (!path.basename(folder).startsWith("OpenAI.Codex_") && path.dirname(folder) !== folder)
          folder = path.dirname(folder);
        // A link that leads anywhere else climbs to the drive and names nothing.
        if (path.basename(folder)) programs.add(path.join(folder, "app", "resources", "codex.exe"));
      } catch {
        // Not a link, or one switched off in Settings.
      }
    }
  }
  return [...programs];
}

/**
 * When Codex at its usage limit can go on. It says so only in words, in this machine's zone: "try again at Dec 10th,
 * 2026 1:26 AM", just "1:26 AM" when that is today, or "later" when it doesn't know.
 */
function limitedUntil(error: string | undefined) {
  if (!error || !/hit your usage limit/i.test(error)) return {};
  const at =
    /\btry again at ([a-z]+ \d{1,2}(?:st|nd|rd|th)?, \d{4} \d{1,2}:\d{2} [ap]m|\d{1,2}:\d{2} [ap]m)\b/i.exec(
      error,
    )?.[1] ??
    /\btry again at ([^\r\n]+?)\.?[ \t\r]*$/im.exec(error)?.[1] ??
    "";
  const clock = /^(\d{1,2}):(\d{2}) ([AP]M)$/i.exec(at);
  let when = Date.parse(at.replace(/(\d)(st|nd|rd|th),/i, "$1,"));
  const now = Date.now();
  if (clock) {
    // Only a reset on Codex's own today is given as a time alone: one already past is over, not tomorrow's.
    const today = new Date(now);
    today.setHours((Number(clock[1]) % 12) + (clock[3].toUpperCase() === "PM" ? 12 : 0), Number(clock[2]), 0, 0);
    when = today.getTime();
  }
  return { limitedUntil: new Date(Number.isNaN(when) ? now + 60 * 60_000 : when).toISOString() };
}

/** Adapters that supply their own browser policy can reuse the launcher without stacking instructions. */
export const codexCommand: Adapter["command"] = (turn) => {
  // The elevated Windows sandbox runs as CodexSandboxUsers. Share only the supplied data, never the run token or key.
  if (process.platform === "win32" && turn.contextFile)
    powershell(`
      try { $sid = ([Security.Principal.NTAccount]::new($env:COMPUTERNAME, 'CodexSandboxUsers')).Translate([Security.Principal.SecurityIdentifier]) }
      catch [Security.Principal.IdentityNotMappedException] { return }
      $file = ${psQuote(turn.contextFile)}
      $acl = [IO.File]::GetAccessControl($file)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'Read', 'Allow'))
      [IO.File]::SetAccessControl($file, $acl)
    `);
  return [
    turn.program ?? findProgram("codex", inTheApp),
    "exec",
    ...(turn.resume ? ["resume"] : []),
    "--json",
    "--skip-git-repo-check",
    ...(turn.model ? ["-m", turn.model] : []),
    ...(turn.effort ? ["-c", `model_reasoning_effort="${turn.effort}"`] : []),
    // Unset, a run takes the tier in ~/.codex/config.toml, a file the Codex app shares: "priority" is its Fast.
    ...(turn.tier ? ["-c", `service_tier="${turn.tier}"`] : []),
    // As config, because `codex exec resume` takes no -s.
    "-c",
    `sandbox_mode="${SANDBOX[turn.access]}"`,
    "-c",
    'approval_policy="never"',
    ...(turn.resume ? [turn.resume] : []),
    turn.prompt,
  ];
};

export default {
  command: (turn) =>
    codexCommand({
      ...turn,
      prompt:
        "本轮通过后台 codex exec 运行，不要假定桌面应用的浏览器连接已带到本轮。" +
        "网页操作使用本轮实际可用的浏览器工具，或使用规则或 Skill 中已明确配置的浏览器入口。" +
        "沿用该入口的会话，只交网页步骤，业务处理和中台回执仍由本轮负责；没有可用入口或需要本人恢复连接时，按待你处理的约定交回。\n\n" +
        turn.prompt,
    }),
  read(stdout, code, stderr) {
    const seen: {
      text?: string;
      session?: string;
      sessionUsage?: object;
      error?: string;
      finished?: boolean;
      started?: boolean;
      completed?: boolean;
    } = {};
    for (const line of stdout.split("\n")) {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      // A login shell's profile prints here too, and `null` is valid JSON.
      if (!event) continue;
      if (event.type === "thread.started") seen.session = event.thread_id;
      else if (event.type === "turn.started") seen.started = true;
      else if (event.type === "item.completed" && event.item?.type === "agent_message") seen.text = event.item.text;
      else if (event.type === "turn.completed") {
        seen.completed = seen.finished = true;
        // A reconnect is announced as an error event and then got over — it fell back to another transport and carried
        // on — so it isn't how the turn ended. A finished run was redone twelve times over one of these.
        delete seen.error;
        const { input_tokens = 0, output_tokens = 0, cached_input_tokens = 0 } = event.usage ?? {};
        seen.sessionUsage = { input: input_tokens, output: output_tokens, cached: cached_input_tokens };
      } else if (event.type === "turn.failed") {
        seen.finished = true;
        seen.error = event.error?.message || "Codex 没跑完这一轮";
      } else if (event.type === "error") seen.error = event.message;
    }
    const { completed, ...reading } = seen;
    // Only a finished turn's last message is its answer; before that it's only as far as it had got.
    if (!completed) delete reading.text;
    if (code !== null && !completed && !reading.error) reading.error = tail(stderr) || "Codex 没有完成并留下实际结果";
    if (completed && !reading.text?.trim()) reading.error = "Codex 没有完成并留下实际结果";
    return code !== null && !completed ? { ...reading, ...limitedUntil(reading.error) } : reading;
  },
  link: (session) => `codex://threads/${session}`,
  check(program) {
    try {
      execFileSync(...commandLine([program ?? findProgram("codex", inTheApp), "login", "status"]), {
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return null;
    } catch (error) {
      return `Codex 没有登录或用不了：运行 codex login（${(error as Error).message.split("\n")[0]}）`;
    }
  },
} satisfies Adapter;
