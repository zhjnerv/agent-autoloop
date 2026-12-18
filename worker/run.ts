// A Windows turn outlives its worker. Its supervisor owns the process tree; this child preserves output and the exit code.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { commandLine, POWERSHELL } from "../host/command.ts";

function cachedJob() {
  const source = path.join(import.meta.dirname, "turn-job.cs");
  const flags = ["/nologo", "/target:exe", "/platform:anycpu", "/optimize+"];
  const local = process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local");
  const directory = path.join(local, "agent-autoloop");
  let executable: string;
  try {
    const hash = createHash("sha256").update(JSON.stringify(flags)).update(readFileSync(source)).digest("hex");
    executable = path.join(directory, `turn-job-${hash}.exe`);
  } catch {
    return;
  }
  if (existsSync(executable)) return executable;

  const framework = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET");
  const compiler =
    process.env.AGENT_AUTOLOOP_CSC ??
    ["Framework64", "Framework"]
      .map((profile) => path.join(framework, profile, "v4.0.30319", "csc.exe"))
      .find(existsSync);
  if (!compiler || !path.isAbsolute(compiler) || !existsSync(compiler)) return;

  const temporary = path.join(directory, `turn-job-${randomUUID()}.tmp.exe`);
  try {
    mkdirSync(directory, { recursive: true });
    const compiled = spawnSync(compiler, [...flags, `/out:${temporary}`, source], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (compiled.status === 0) renameSync(temporary, executable);
  } catch {
    // A different turn can publish and launch the executable before this rename.
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Cache access can fail without preventing the PowerShell fallback.
    }
  }
  return existsSync(executable) ? executable : undefined;
}

if (process.argv[2] === "--supervise") {
  // The helper stays in Node's Windows job, so killing this supervisor also closes the helper's job and the Agent tree.
  const job = cachedJob();
  const args = job
    ? [process.execPath, path.join(import.meta.dirname, "run.ts"), process.argv[3]]
    : [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(import.meta.dirname, "windows.ps1"),
        "-RunFile",
        process.argv[3],
        "-Marker",
        process.argv[4],
      ];
  const child = spawn(job ?? POWERSHELL, args, { stdio: "inherit", windowsHide: true });
  child.on("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  const { argv, cwd, exit } = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const publish = (code: number) => {
    writeFileSync(`${exit}.tmp`, String(code), { mode: 0o600 });
    renameSync(`${exit}.tmp`, exit);
  };
  // The command line Windows starts has a limit, and a long prompt passed on it reaches it; spawn may throw that at once.
  const said = (error: NodeJS.ErrnoException) =>
    error.code === "ENAMETOOLONG"
      ? `命令行太长：约 ${argv.join(" ").length} 个字符，Windows 最多 32767。` +
        "把规则里长的说明写进 Skill，提示词里只留一句加载它。"
      : error.message;
  try {
    const [program, args] = commandLine(argv);
    const child = spawn(program, args, { cwd, stdio: "inherit", windowsHide: true });
    child.on("error", (error) => {
      console.error(said(error));
      publish(127);
    });
    child.on("exit", (code) => publish(code ?? 1));
  } catch (error) {
    console.error(said(error as NodeJS.ErrnoException));
    publish(127);
  }
}
