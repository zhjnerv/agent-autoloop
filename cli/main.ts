// The command line: what a person, or their Agent, types.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { hubClient } from "../protocol/client.ts";
import { parseRules } from "../protocol/rules.ts";
import { CONFIG_FILE, parseListen, readConfig, writeConfig, type Config } from "../host/config.ts";
import { HOME, RULES_FILE } from "../host/home.ts";
import { findOnPath, psQuote } from "../host/command.ts";
import { privateDirectory } from "../host/files.ts";
import {
  aboveDesktop,
  installService,
  leftToSystem,
  removeService,
  restartService,
  runningUp,
  serviceLogs,
  serviceRunning,
  startupInstead,
  systemUnit,
  untilAnswering,
} from "../host/service.ts";
import { versionLine } from "../host/version.ts";
import { clockFor, colorFor, render, replayCommand, skippedLine } from "./status.ts";
import { attemptsOf, newFailure, waitingRetry } from "./try.ts";

const ROOT = path.join(import.meta.dirname, "..");
const PROGRAM = path.join(ROOT, "bin", "agent-autoloop.ts");

const HELP = `Agent 自动化中台

  agent-autoloop init [--agent claude|codex] [--command '某个命令 {prompt}'] [--port 3350] [--no-service]
                                    在这台电脑上装好：一个人一台电脑就够
  agent-autoloop try                     用你的 Agent 跑一遍完整流程
  agent-autoloop wakeups [规则] [--limit 条数] [--json]  按触发原因核对历史轮次和用量（默认最近 100 条）
  agent-autoloop why <第几轮> [--json]  查看时间线；--json 输出原始事实
  agent-autoloop conformance <地址> --config <测试凭据文件>
                                    在测试中台上检查协议
  agent-autoloop status [--json]         现在什么情况：谁在线、等你什么、在做什么、做过什么、花了多少
                                     --json 输出 /v1/state 的原始结构，给脚本用
  agent-autoloop runs [规则] [--before <第几轮>] [--json]
                                    列出做完的轮次，可以只看一条规则、往前翻；细节再用 why
  agent-autoloop answer <卡片> [序号] [--text 别的想法]
                                    回答一张卡片；通知不用写序号
  agent-autoloop resolve <卡片> <结果>   这件事不用决定了，写一句结果
  agent-autoloop doctor                  查哪里没配好
  agent-autoloop check [文件]            检查规则文件，不碰中台；不写文件就查 rules.json
  agent-autoloop rules explain [文件]    按本机 rules.json（或指定草稿）说明生效的规则、Agent、通道和下次定时
  agent-autoloop pause <规则> [--reason 原因] [--until 时间]
                                    暂停一条规则：到点不跑、来事件不接也不排队，直到恢复
  agent-autoloop resume <规则>
                                    恢复，列出暂停期间跳过的事件；错过的时段不补跑
  agent-autoloop replay <规则> --since <时间>
                                    补跑这条规则从这个时间起暂停时跳过的事件，每条只补一次
  agent-autoloop run <规则> [--subject 对象] [--reason 说明]
                                    立即运行一轮，照常排队派活
  agent-autoloop emit <类型> [--dry-run] [--subject x] [--summary x] [--detail x] [--link x] [--id x] [--key 来源密钥]
                                    发一条事件；--dry-run 只预演会派给谁，不连接中台
  agent-autoloop tell <编号> [--task 定时任务名]
                                    直接告诉你一件事，内容从标准输入读
  agent-autoloop ask --task <定时任务名>
                                    定时任务问你一件事：标准输入传回执那样的 ask；你答了，它的 Agent 在 cwd 接着做
  agent-autoloop stop <第几轮>           停掉一轮
  agent-autoloop key new <source|worker|channel|owner> <名字>
                                    新建一把密钥（只显示这一次）
  agent-autoloop key list                有哪些密钥
  agent-autoloop key remove <种类> <名字>  立即收回一把密钥
  agent-autoloop add <git 地址>           安装插件，不自动更新
  agent-autoloop mcp                      用标准输入输出连接 MCP 客户端
  agent-autoloop join <中台地址> --worker <名字> --key <密钥> [--no-service]
                                    另一台电脑只接活时用
  agent-autoloop backup [目录]           备份数据库、主密钥、配置、规则和 secrets.env；不填目录就放在 ~/.agent-autoloop/backups
  agent-autoloop restore <目录> [--yes]  停掉中台后，用一次备份恢复本机数据
  agent-autoloop update                  更新到最新发布的版本
  agent-autoloop uninstall [--yes]       卸载程序并保留数据；--yes 跳过确认
  agent-autoloop --version               版本和当前提交
  agent-autoloop help                    这份说明
  agent-autoloop up                      启动（平时由系统服务调用）
  agent-autoloop service install|remove  系统服务

配置和数据在 ${HOME}。规则在 ${RULES_FILE}，改了自动生效。`;

const INIT_USAGE = `用法：agent-autoloop init [--agent claude|codex] [--command '某个命令 {prompt}'] [--port 3350] [--no-service]

  --agent      只接这个 Agent：claude 或 codex。不写就接本机装好的全部
  --command    改用别的命令行 Agent；{prompt} 会作为一个独立参数传进去，带空格的路径用引号括起来；
               这台电脑上找不到这个程序就不装
  --port       中台监听的端口，默认 3350
  --no-service 先不装系统服务，之后手动运行 agent-autoloop up`;

const TRY_USAGE = `用法：agent-autoloop try

用本机接好的 Agent 跑一遍完整流程：提问，进程退出等你回复，你拍板，它接着干完。`;

const STATUS_USAGE = `用法：agent-autoloop status [--json]

现在什么情况：谁在线、等你什么、在做什么、做过什么、花了多少。
  --json  输出 /v1/state 的原始结构，给脚本和看板用`;

const RUNS_USAGE = `用法：agent-autoloop runs [规则] [--before <第几轮>] [--json]

列出做完的轮次，新的在前，一次 20 轮：编号、结束时间、怎么样了、规则和结果。
  规则      只看这一条规则的
  --before  从这一轮往前列，接着上一次列到的地方
  --json    输出这些轮次的原始结构和下一页的 before，给脚本用`;

const UPDATE_USAGE = `用法：agent-autoloop update

更新到最新发布的版本。没有参数。`;

const UNINSTALL_USAGE = `用法：agent-autoloop uninstall [--yes]

卸载程序并保留规则、密钥和记录。
  --yes  跳过确认`;

const RESTORE_USAGE = `用法：agent-autoloop restore <目录> [--yes]

恢复会替换本机的数据库、主密钥、配置、规则和 secrets.env；先停掉中台，--yes 跳过确认。`;

type CommandSyntax = { flags: string[]; positionals: number | Record<string, number>; usage: string };

/** What each command reads besides its own words, and how to use it. */
const TAKES: Record<string, CommandSyntax> = {
  add: { flags: [], positionals: 1, usage: "用法：agent-autoloop add <git 地址>" },
  answer: { flags: ["text"], positionals: 2, usage: "用法：agent-autoloop answer <卡片> [序号] [--text 别的想法]" },
  ask: {
    flags: ["task"],
    positionals: 0,
    usage: `用法：agent-autoloop ask --task <定时任务名>，问题从标准输入读：
  { "title": "…", "text": "…", "options": ["…", "…"], "recommend": 0, "about": "留给接着做的", "key": "这件事的固定名字" }
rules.json 里这个定时任务要写 cwd；你答了，中台叫醒它的 Agent 在 cwd 照 skill、prompt 接着做。`,
  },
  backup: { flags: [], positionals: 1, usage: "用法：agent-autoloop backup [目录]" },
  check: { flags: [], positionals: 1, usage: "用法：agent-autoloop check [文件]" },
  conformance: {
    flags: ["config"],
    positionals: 1,
    usage: "用法：agent-autoloop conformance <测试中台地址> --config <测试凭据文件>",
  },
  doctor: { flags: [], positionals: 0, usage: "用法：agent-autoloop doctor" },
  emit: {
    flags: ["dry-run", "subject", "summary", "detail", "link", "id", "key"],
    positionals: 1,
    usage:
      "用法：agent-autoloop emit <类型> [--dry-run] [--subject x] [--summary x] [--detail x] [--link x] [--id x] [--key 来源密钥]",
  },
  help: { flags: [], positionals: 0, usage: HELP },
  init: { flags: ["agent", "command", "port", "no-service"], positionals: 0, usage: INIT_USAGE },
  join: {
    flags: ["worker", "key", "no-service"],
    positionals: 1,
    usage: "用法：agent-autoloop join <中台地址> --worker <名字> --key <密钥> [--no-service]",
  },
  key: {
    flags: [],
    positionals: { list: 1, new: 3, remove: 3 },
    usage: `用法：agent-autoloop key new <source|worker|channel|owner> <名字>
      agent-autoloop key list
      agent-autoloop key remove <种类> <名字>`,
  },
  mcp: { flags: [], positionals: 0, usage: "用法：agent-autoloop mcp" },
  pause: {
    flags: ["reason", "until"],
    positionals: 1,
    usage: "用法：agent-autoloop pause <规则> [--reason 原因] [--until 时间]",
  },
  // Only its first word is read as anything: the rest is a result in someone's own words, dashes and all.
  resolve: { flags: [], positionals: 1, usage: "用法：agent-autoloop resolve <卡片> <结果>" },
  restore: { flags: ["yes"], positionals: 1, usage: RESTORE_USAGE },
  resume: { flags: [], positionals: 1, usage: "用法：agent-autoloop resume <规则>" },
  replay: {
    flags: ["since"],
    positionals: 1,
    usage: "用法：agent-autoloop replay <规则> --since <时间>（恢复时打印的就是这条命令）",
  },
  rules: { flags: [], positionals: 2, usage: "用法：agent-autoloop rules explain [文件]" },
  runs: { flags: ["before", "json"], positionals: 1, usage: RUNS_USAGE },
  wakeups: {
    flags: ["limit", "json"],
    positionals: 1,
    usage: "用法：agent-autoloop wakeups [规则] [--limit 正整数] [--json]",
  },
  run: {
    flags: ["subject", "reason"],
    positionals: 1,
    usage: "用法：agent-autoloop run <规则> [--subject 对象] [--reason 说明]",
  },
  service: { flags: [], positionals: 1, usage: "用法：agent-autoloop service install|remove" },
  status: { flags: ["json"], positionals: 0, usage: STATUS_USAGE },
  stop: { flags: [], positionals: 1, usage: "用法：agent-autoloop stop <第几轮>" },
  tell: {
    flags: ["task"],
    positionals: 1,
    usage: "用法：agent-autoloop tell <编号> [--task 定时任务名]，内容从标准输入读",
  },
  try: { flags: [], positionals: 0, usage: TRY_USAGE },
  uninstall: { flags: ["yes"], positionals: 0, usage: UNINSTALL_USAGE },
  up: { flags: [], positionals: 0, usage: "用法：agent-autoloop up" },
  update: { flags: [], positionals: 0, usage: UPDATE_USAGE },
  why: { flags: ["json"], positionals: 1, usage: "用法：agent-autoloop why <第几轮> [--json]" },
  "--help": { flags: [], positionals: 0, usage: HELP },
  "-h": { flags: [], positionals: 0, usage: HELP },
  "--version": { flags: [], positionals: 0, usage: "用法：agent-autoloop --version" },
};

type Flags = Record<string, string | true>;
const BOOLEAN_FLAGS = new Set(["dry-run", "json", "no-service", "yes"]);
const WORDS_FLAGS = new Set(["detail", "link", "reason", "subject", "summary", "text"]);

function flags(args: string[]) {
  const named: Flags = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("--")) {
      rest.push(args[i]);
      continue;
    }
    const eq = args[i].indexOf("=", 2);
    if (eq !== -1) {
      named[args[i].slice(2, eq)] = args[i].slice(eq + 1);
      continue;
    }
    const name = args[i].slice(2);
    if (BOOLEAN_FLAGS.has(name)) named[name] = true;
    else if (args[i + 1] !== undefined && !args[i + 1].startsWith("--")) named[name] = args[++i];
    else named[name] = true;
  }
  return { named, rest };
}
const text = (value: string | true | undefined) => (typeof value === "string" ? value : undefined);
const fail = (words: string): never => {
  console.error(words);
  process.exit(1);
};

/**
 * Stops at a flag the command doesn't read. A misspelt --port would otherwise install with the default in silence, and
 * --help would install at all.
 */
function refuseUnknownFlags(args: string[], { flags: known, positionals, usage }: CommandSyntax) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    process.exit(0);
  }
  const { named, rest } = flags(args);
  const unknown = Object.keys(named).filter((name) => !known.includes(name));
  if (unknown.length) fail(`不认识的参数：${unknown.map((name) => `--${name}`).join("、")}\n\n${usage}`);
  const badBool = Object.entries(named).find(([name, value]) => BOOLEAN_FLAGS.has(name) && value !== true);
  if (badBool) fail(`--${badBool[0]} 不接参数值\n\n${usage}`);
  // Words of someone's own may be empty, as a script passing an empty variable makes them; a setting may not.
  const missing = Object.entries(named).find(
    ([name, value]) => !BOOLEAN_FLAGS.has(name) && (value === true || (value === "" && !WORDS_FLAGS.has(name))),
  );
  if (missing) fail(`--${missing[0]} 要写参数值\n\n${usage}`);
  const short = rest.find((word) => /^-[^-]/.test(word));
  if (short) fail(`不认识的参数：${short}\n\n${usage}`);
  const allowed = typeof positionals === "number" ? positionals : (positionals[rest[0]] ?? 0);
  const extra = rest.slice(allowed);
  if (extra.length) fail(`不认识的参数：${extra.join("、")}\n\n${usage}`);
}

const client = (key: string, config = readConfig()) => hubClient(config.url, key);
const ownerClient = (config = readConfig()) =>
  client(config.owner ?? fail("这台电脑上没有本人的密钥（只接活的电脑看不了）"), config);

/** The first rules of a new install: its agents and one rule to try the whole loop with. */
function starterRules(agents: Record<string, object>, first: string) {
  return {
    sources: { local: { name: "本机" } },
    agents,
    channels: { desktop: { name: "桌面通知" } },
    rules: [
      {
        name: "试一下",
        when: { source: "local", types: ["try.*"] },
        to: first,
        cwd: path.join(HOME, "try"),
        prompt:
          "这是 agent-autoloop try 的试跑，不要改任何文件，不要做别的事。读资料文件。" +
          "如果 answers 是空的，就问一个问题：title 写“试跑：选一个颜色”，text 写“这是一次试跑，选哪个都行。”，" +
          'options 写 ["蓝色","绿色"]，key 写 try-color，第一行结论写“问了一个问题”。' +
          "如果 answers 不是空的，第一行结论写“你选了某某，试跑通过”，把某某换成 answers 里的 chosen（所选那项的文字），不附回执。",
      },
    ],
    elsewhere: [],
  };
}

/** Shows the user's Agents how to set it up. Only for the install in its usual place, never over their own. */
function linkSkill() {
  if (process.env.AGENT_AUTOLOOP_HOME) return;
  for (const agent of [".claude", ".codex"]) {
    if (!existsSync(path.join(homedir(), agent))) continue;
    const link = path.join(homedir(), agent, "skills", "agent-autoloop");
    if (lstatSync(link, { throwIfNoEntry: false })) continue;
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(path.join(ROOT, "skills", "agent-autoloop"), link, process.platform === "win32" ? "junction" : "dir");
  }
}

/** What to type to run this program: its name if that's what a shell finds, otherwise where it is. */
function howToRun() {
  if (process.platform === "win32") {
    const found = findOnPath("agent-autoloop");
    if (found && realpathSync(found) === realpathSync(path.join(ROOT, "bin", "agent-autoloop.cmd")))
      return "agent-autoloop";
    return `& ${psQuote(process.execPath)} ${psQuote(PROGRAM)}`;
  }
  const found = spawnSync("/bin/sh", ["-c", "command -v agent-autoloop"], { encoding: "utf8" }).stdout.trim();
  if (found && realpathSync(found) === realpathSync(PROGRAM)) return "agent-autoloop";
  return /\s/.test(PROGRAM) ? `'${PROGRAM}'` : PROGRAM;
}

/**
 * A command line split the way a shell would: spaces part words, quotes keep one together and are dropped. No escapes, as
 * a Windows path is all backslashes. Null when a quote is left open.
 */
function commandWords(line: string) {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + char;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

/** What was asked for on the command line, or whichever of the usual Agents is installed. */
async function agentsToUse(named: Flags, worker: string) {
  const agents: Record<string, { name: string; worker: string; use: string; command?: string[] }> = {};
  const { adapterFor, onPath } = await import("../worker/agents.ts");
  const command = text(named.command);
  if (command) {
    const words = commandWords(command);
    if (!words?.length) return fail(`--command 里有没配对的引号：${command}`);
    // Found now, or every run of every rule fails later with the install long said to be done.
    const [first] = words;
    const pathLike = /[\\/]/.test(first);
    const program = pathLike ? path.resolve(first) : first;
    const there = pathLike
      ? existsSync(program)
      : // Where the rule will look, not where a built-in Agent may also look: a rule's command runs in a login shell.
        /^[\w.+@-]+$/.test(first) && Boolean(onPath(first));
    if (!there) return fail(`找不到 ${first}：先装好它，或者在 --command 里写它的完整路径。`);
    agents.agent = { name: "Agent", worker, use: "command", command: [program, ...words.slice(1)] };
    return agents;
  }
  const wanted = text(named.agent);
  const emptyTurn = {
    prompt: "",
    session: "",
    resume: null,
    cwd: "",
    access: "edit",
    contextFile: "",
    folder: "",
  } as const;
  for (const name of ["claude", "codex"]) {
    if (wanted && wanted !== name) continue;
    const adapter = await adapterFor(name);
    try {
      // An adapter finds its program to build the command line, and throws if it's not there.
      adapter.command(emptyTurn);
      agents[name] = { name: name === "claude" ? "Claude Code" : "Codex", worker, use: name };
    } catch {}
  }
  return agents;
}

async function init(args: string[]) {
  const { named, rest } = flags(args);
  // `init -p 4000` would otherwise install on the default port in silence.
  if (rest.length) return fail(`不认识的参数：${rest.join(" ")}\n\n${INIT_USAGE}`);
  if (existsSync(CONFIG_FILE)) return fail(`已经装过了：${CONFIG_FILE}`);
  if (named.port === true) return fail(INIT_USAGE);
  const portText = text(named.port) ?? "3350";
  let port: number;
  try {
    port = parseListen(`127.0.0.1:${portText}`).port;
  } catch {
    return fail(`--port 要写 1 到 65535 之间的整数端口：${portText}`);
  }
  privateDirectory(HOME);
  mkdirSync(path.join(HOME, "try"), { recursive: true });
  const hostName = hostname()
    .toLowerCase()
    .replace(/\.local$/, "");
  const worker = hostName.replace(/[^a-z0-9-]/g, "-").replace(/^[^a-z]+/, "") || "this-machine";
  const agents = await agentsToUse(named, worker);
  if (!Object.keys(agents).length) {
    return fail(
      "这台电脑上没找到 Claude Code 或 Codex。先装好并登录，" +
        "或者用 --command 指定别的命令行 Agent，比如 --command 'hermes chat -Q -q {prompt}'",
    );
  }
  const url = `http://127.0.0.1:${port}`;
  const ownRules = !existsSync(RULES_FILE);
  if (ownRules) {
    writeFileSync(RULES_FILE, `${JSON.stringify(starterRules(agents, Object.keys(agents)[0]), null, 2)}\n`);
  }
  const { addKey } = await import("../host/runtime.ts");
  const config: Config = {
    url,
    hub: { listen: `127.0.0.1:${port}`, publicUrl: url },
    worker: { name: worker, key: addKey("worker", worker) },
    source: { name: "local", key: addKey("source", "local") },
    owner: addKey("owner", "owner"),
    // A channel only rules.json knows about, or only this file, would do nothing: it's on only if both are ours to write.
    ...(ownRules && { channels: { desktop: { key: addKey("channel", "desktop") } } }),
  };
  writeConfig(config);
  linkSkill();
  if (!named["no-service"]) {
    installService();
    await waitForHub();
  }
  const names = Object.values(agents).map((agent) => agent.name);
  const reach = ownRules ? "  通道：桌面通知\n" : "";
  const run = howToRun();
  const next = named["no-service"]
    ? `先运行 ${run} up 启动中台，再开一个终端运行 ${run} try 跑一遍完整流程。`
    : `运行 ${run} try 跑一遍完整流程。`;
  console.log(`装好了。\n  Agent：${names.join("、")}\n${reach}  规则：${RULES_FILE}\n\n${next}`);
}

async function join(args: string[]) {
  const { named, rest } = flags(args);
  const [url] = rest;
  const name = text(named.worker);
  const key = text(named.key);
  if (!url || !name || !key) return fail(TAKES.join.usage);
  const badAddress = "中台地址要写完整的 http:// 或 https:// 地址，不能带账号、查询参数或片段";
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return fail(badAddress);
  }
  if (
    !["http:", "https:"].includes(address.protocol) ||
    address.username ||
    address.password ||
    address.search ||
    address.hash
  ) {
    return fail(badAddress);
  }
  // Joining another hub must not silently replace this machine's existing hub, worker or owner keys.
  if (existsSync(CONFIG_FILE)) {
    return fail(`已经配置过了：${CONFIG_FILE}。为防止覆盖现有设置，请先备份并手动修改配置。`);
  }
  writeConfig({ url, worker: { name, key } });
  if (!named["no-service"]) installService();
  const next = named["no-service"] ? `运行 ${howToRun()} up 开始。` : "";
  console.log(`这台电脑以 ${name} 的身份接活了。${next}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Card = {
  id: number;
  rule: string;
  kind: string;
  title: string;
  text: string;
  options: string[];
  recommend: number | null;
};

function showCard(card: Card) {
  console.log(`\n【${card.kind === "ask" ? "等你决定" : "要你留意"}】#${card.id} ${card.title}`);
  if (card.text) console.log(card.text);
  if (card.kind !== "ask") return;
  card.options.forEach((option, index) => {
    console.log(`  ${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`);
  });
}

const howToAnswer = (card: Card) =>
  card.kind === "ask" ? `回答：agent-autoloop answer ${card.id} <序号>` : `处理完了：agent-autoloop answer ${card.id}`;

async function chooseAt(terminal: ReturnType<typeof createInterface>, card: Card) {
  for (;;) {
    const choice = Number(await terminal.question("\n选几？"));
    if (Number.isInteger(choice) && choice >= 1 && choice <= card.options.length) return choice - 1;
    console.log(`输入 1 到 ${card.options.length}。`);
  }
}

async function tryIt() {
  const config = readConfig();
  if (!config.source) return fail("这台电脑上没有来源的密钥。");
  const owner = ownerClient(config);
  const stamp = Date.now();
  // A hub that can't be reached is said just below, when the event doesn't go through.
  const before = await owner.state().catch(() => ({ runs: [] }));
  const attempts = attemptsOf(before.runs);
  const { routed, paused } = await client(config.source.key, config)
    .event({ id: `try-${stamp}`, type: "try.start", subject: `#${stamp}` })
    .catch((error) => fail(`连不上中台（${error.message}）：先 agent-autoloop up 或 agent-autoloop service install`));
  if (!routed.length) {
    if (paused?.length) return fail(`试跑规则暂停中：${paused.join("、")}。恢复后再试。`);
    return fail("没有规则接 try.start 事件。检查试跑规则后再试。");
  }
  const retrying = waitingRetry(before.runs, routed);
  if (retrying) {
    const clock = { timeZone: before.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
    const time = new Date(retrying.notBefore).toLocaleString("zh-CN", clock);
    console.log(`上一次没跑成（${retrying.error}），${time} 会自动再试，这次的事件会一起处理。`);
  } else console.log("事件发出去了，Agent 开始干活……");
  let asked: number | null = null;
  for (let i = 0; i < 300; i++) {
    await sleep(1000);
    const state = await owner.state();
    const failed = newFailure(state.runs, attempts, routed);
    if (failed) return fail(`Agent 没跑成：${failed.error}\n运行 agent-autoloop doctor 看看。`);
    if (asked === null) {
      // An agent asking the same thing again lands on the card already open, so this may be from before: it's the one.
      const card: Card | undefined = state.cards.find(
        (open: Card) => routed.includes(open.rule) && open.kind === "ask" && open.title.startsWith("试跑"),
      );
      if (!card) continue;
      asked = card.id;
      console.log("\nAgent 结束了这一轮，问了你一个问题。它现在不占进程、不花 Token。");
      showCard(card);
      if (!process.stdin.isTTY) {
        console.log(`${howToAnswer(card)}\n答完运行 agent-autoloop status，能看到它接着把活干完。`);
        return;
      }
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      const choice = await chooseAt(terminal, card);
      terminal.close();
      await owner.answer(card.id, { choice });
      console.log("收到，Agent 接着干……");
      continue;
    }
    const done = state.recentCards.find(
      (card: { id: number; state: string }) => card.id === asked && card.state === "done",
    );
    if (done) {
      console.log(
        `它把活干完了：${done.result}\n\n通了。接下来把 ${RULES_FILE} 改成你自己的规则，或者跟你的 Agent 说一句。`,
      );
      return;
    }
  }
  fail("五分钟没等到结果。运行 agent-autoloop doctor 看看。");
}

async function status(named: Flags) {
  const state = await ownerClient().state();
  if (named.json !== undefined) return console.log(JSON.stringify(state, null, 2));
  console.log(render(state, { color: colorFor(process.stdout, process.env), columns: process.stdout.columns }));
}

async function runs(args: string[]) {
  const { named, rest } = flags(args);
  if (rest.length > 1 || named.before === true) return fail(RUNS_USAGE);
  const before = named.before === undefined ? undefined : positiveInteger(named.before, RUNS_USAGE);
  const owner = ownerClient();
  const { readRuns, runsText } = await import("./runs.ts");
  const found = await readRuns(owner, rest[0], before);
  if (named.json !== undefined) return console.log(JSON.stringify({ runs: found.runs, before: found.more }, null, 2));
  const color = colorFor(process.stdout, process.env);
  console.log(runsText(found, { rule: rest[0], color, columns: process.stdout.columns }));
}

async function wakeups(args: string[]) {
  const { named, rest } = flags(args);
  if (rest.length > 1 || named.limit === true) return fail(TAKES.wakeups.usage);
  const limit = named.limit === undefined ? 100 : positiveInteger(named.limit, TAKES.wakeups.usage);
  const { wakeupReport, wakeupText } = await import("./wakeups.ts");
  const report = await wakeupReport(ownerClient(), rest[0], limit);
  console.log(named.json ? JSON.stringify(report, null, 2) : wakeupText(report));
}

async function answer(args: string[]) {
  const { named, rest } = flags(args);
  const card = positiveInteger(rest[0], TAKES.answer.usage);
  const choice = rest[1] === undefined ? undefined : positiveInteger(rest[1], TAKES.answer.usage) - 1;
  const words = text(named.text);
  const done = await ownerClient().answer(card, {
    ...(choice !== undefined && { choice }),
    ...(words && { text: words }),
  });
  console.log(
    !done.changed
      ? "这张卡片已经处理过了，这次没有改动。"
      : done.state === "closed"
        ? "结案了。"
        : "收到，Agent 接着干。",
  );
}

async function resolve(args: string[]) {
  const [id, ...words] = args;
  const card = positiveInteger(id, TAKES.resolve.usage);
  if (!words.length) return fail(TAKES.resolve.usage);
  const { changed } = await ownerClient().resolve(card, words.join(" "));
  console.log(changed ? "结案了。" : "这张卡片已经处理过了，这次没有改动。");
}

async function pause(args: string[]) {
  const { named, rest } = flags(args);
  const body = {
    ...(text(named.reason) && { reason: text(named.reason) }),
    ...(text(named.until) && { until: text(named.until) }),
  };
  if (!rest[0]) return fail(TAKES.pause.usage);
  const done = await ownerClient().pause(rest[0], body);
  const { since, until, skipped } = done.paused;
  const ends = until ? `，${localClock().when(until)} 自动恢复` : "";
  const lines = [done.changed ? `暂停了「${done.rule}」${ends}。` : `「${done.rule}」本来就暂停着${ends}。`];
  // A schedule lets its moments pass and keeps no events.
  if (skipped === null) lines.push("暂停期间到点不跑，恢复后也不补跑错过的时段。");
  else if (!until) lines.push("暂停期间来的事件这条规则不接，也不排队等恢复；恢复时会列出这些事件，可以补跑。");
  // Nobody reads anything when a pause ends by itself, so the way to replay is told now.
  else
    lines.push(
      "暂停期间来的事件这条规则不接，也不排队；到时不会列出，之后补跑：",
      `  ${replayCommand(done.rule, since)}`,
    );
  if (skipped?.count) lines.push(`到现在跳过了 ${skipped.count} 条事件。`);
  console.log(lines.join("\n"));
}

/** Times from the hub as they read here, for what answers a command rather than the state. */
const localClock = () =>
  clockFor({ now: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });

async function resume(args: string[]) {
  const { rest } = flags(args);
  if (!rest[0]) return fail(TAKES.resume.usage);
  const done = await ownerClient().resume(rest[0]);
  if (!done.changed) return console.log(`「${done.rule}」本来就没暂停。`);
  const { since, skipped } = done.paused ?? {};
  const { when } = localClock();
  const lines = [`恢复了「${done.rule}」。`];
  if (skipped === null) lines[0] += "错过的时段不补跑，从下一个时刻照常跑。";
  else if (skipped?.count === 0) lines[0] += "暂停期间没有跳过事件。";
  else if (skipped) {
    lines[0] += `暂停期间（${when(since)} 起）跳过了 ${skipped.count} 条事件，没有补跑：`;
    const room = Math.min(process.stdout.columns || 100, 120) - 2;
    for (const event of skipped.events) lines.push(`  ${skippedLine(event, room, when)}`);
    if (skipped.count > skipped.events.length) {
      lines.push(`  共 ${skipped.count} 条，这里列出最近 ${skipped.events.length} 条`);
    }
    lines.push(`补跑这 ${skipped.count} 条：${replayCommand(done.rule, since)}`);
  }
  console.log(lines.join("\n"));
}

async function replay(args: string[]) {
  const { named, rest } = flags(args);
  const since = text(named.since);
  if (!rest[0] || !since) return fail(TAKES.replay.usage);
  const done = await ownerClient().replay(rest[0], { since });
  if (!done.events.length) return console.log("没有要补跑的事件：这段时间没有跳过的，或者都已经补跑过了。");
  console.log(`补跑了 ${done.events.length} 条，排上了第 ${done.runs.join("、")} 轮。`);
}

async function runNow(args: string[]) {
  const { named, rest } = flags(args);
  if (!rest[0]) return fail(TAKES.run.usage);
  const body = {
    ...(text(named.subject) && { subject: text(named.subject) }),
    ...(text(named.reason) && { reason: text(named.reason) }),
  };
  const done = await ownerClient().run(rest[0], body);
  console.log(`排上了：第 ${done.run} 轮。`);
}

async function doctor() {
  // Set as each failure is printed, not once at the end: the run stops early when there's no config yet.
  const say = (ok: boolean, words: string) => {
    console.log(`${ok ? "●" : "○"} ${words}`);
    if (!ok) process.exitCode = 1;
  };
  say(Number(process.versions.node.split(".")[0]) >= 24, `Node ${process.versions.node}`);
  if (!existsSync(CONFIG_FILE)) return say(false, "还没装好：运行 agent-autoloop init");
  const config = readConfig();
  if (config.hub) {
    try {
      const { channels } = checkRulesFile(RULES_FILE);
      say(true, `规则 ${RULES_FILE}`);
      for (const [id, channel] of Object.entries(channels)) {
        // Nobody answers from a desktop notification, and a link goes only to whoever it's sent to.
        if (id !== "desktop" && !channel.links && !channel.answerers) {
          console.log(`○ ${channel.name}没写 answerers：这个通道里谁都能回答卡片。`);
        }
      }
    } catch (error) {
      say(false, (error as Error).message);
    }
  }
  if (serviceRunning()) say(true, "系统服务在跑");
  else if (systemUnit()) say(true, "系统级服务在跑");
  else say(false, "系统服务没在跑：agent-autoloop service install");
  try {
    const health = await (
      await fetch(`${config.url.replace(/\/$/, "")}/healthz`, { signal: AbortSignal.timeout(5000) })
    ).json();
    say(health.ok === true, `中台 ${config.url}（${String(health.commit).slice(0, 12)}）`);
  } catch (error) {
    say(false, `连不上中台 ${config.url}：${(error as any).cause?.code ?? (error as Error).message}`);
  }
  if (config.owner) {
    try {
      const state = await ownerClient(config).state();
      for (const agent of state.agents) {
        say(agent.online, `${agent.name}（${agent.worker}）${agent.online ? "在线" : "不在线"}`);
        if (agent.worker === config.worker?.name) {
          const { adapterFor } = await import("../worker/agents.ts");
          const problem = await adapterFor(agent.use).then(
            (adapter) => adapter.check?.(agent.program) ?? null,
            (error) => String(error.message),
          );
          say(!problem, problem ?? `${agent.name} 可以用`);
        }
      }
      for (const channel of state.channels) {
        say(channel.online, `${channel.name}${channel.online ? "在线" : "不在线"}`);
        const failure = channel.lastFailure;
        if (!failure) continue;
        // Not "still retrying": a card closed before it got through is never tried again, though its failure stays the last.
        const tried = `试了 ${failure.tries} 次${failure.givenUp ? "，已经不再重试" : ""}`;
        say(false, `${channel.name}最近一张卡片（#${failure.card}）没送到：${failure.error}（${tried}）`);
      }
      const manual = path.join(ROOT, "skills", "agent-autoloop", "SKILL.md");
      if (!state.channels.length) {
        console.log(`○ 还没接通道：Agent 问你时不会主动告诉你，要自己运行 agent-autoloop status 看。接法见 ${manual}`);
      } else if (state.channels.length === 1 && state.channels[0].id === "desktop") {
        console.log(
          "○ 只接了桌面通知：Agent 问你时只有这台电脑会弹通知，人不在电脑前、或者电脑没有图形界面就看不到。" +
            `要发到飞书、钉钉这些地方，接法见 ${manual}`,
        );
      }
    } catch (error) {
      say(false, `读不到中台状态：${(error as Error).message}`);
    }
  }
}

/** Only reads the file: checking a draft must not open the hub's database or load the draft into it. */
function checkRulesFile(file: string) {
  let json: string;
  try {
    json = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`读不到 ${file}：${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  return parseRules(json, Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone);
}

function check(args: string[]) {
  const file = path.resolve(args[0] ?? RULES_FILE);
  checkRulesFile(file);
  console.log(`规则没问题：${file}`);
}

async function key(args: string[]) {
  const [action, kind, name] = args;
  if (action === "remove") {
    if (!kind || !name) return fail("用法：agent-autoloop key remove <种类> <名字>");
    const { changed } = await ownerClient().removeKey(kind, name);
    console.log(changed ? "密钥已失效。" : "没有这把密钥，可能已经删过了。");
    return;
  }
  const { addKey, listKeys } = await import("../host/runtime.ts");
  if (action === "list") {
    for (const row of listKeys()) console.log(`${row.kind} ${row.name} ${row.created_at}`);
    return;
  }
  if (action !== "new" || !["source", "worker", "channel", "owner"].includes(kind) || !name) {
    return fail("用法：agent-autoloop key new <source|worker|channel|owner> <名字>");
  }
  console.log(addKey(kind as "source", name));
}

async function emit(args: string[]) {
  const { named, rest } = flags(args);
  const config = readConfig();
  const type = rest[0] ?? fail(TAKES.emit.usage);
  const event = {
    id: text(named.id) ?? randomUUID(),
    type,
    ...(text(named.subject) && { subject: text(named.subject) }),
    ...(text(named.summary) && { summary: text(named.summary) }),
    ...(text(named.detail) && { detail: text(named.detail) }),
    ...(text(named.link) && { link: text(named.link) }),
  };
  if (named["dry-run"] !== undefined) {
    // The hub tells a source by its key, and only the key's own source is known here.
    if (text(named.key)) return fail("--dry-run 按这台电脑的来源预演，不能和 --key 一起用");
    if (!config.source) return fail("这台电脑上没有来源的密钥：--dry-run 需要知道来源名");
    const { previewEvent } = await import("./explain.ts");
    console.log("预演（按本机 rules.json，不连接中台、不写日志）：");
    for (const line of previewEvent(readFileSync(RULES_FILE, "utf8"), config.source.name, event)) console.log(line);
    return;
  }
  const secret = text(named.key) ?? config.source?.key ?? fail("这台电脑上没有来源的密钥：用 --key");
  const answer = await client(secret, config).event(event);
  const paused = answer.paused?.length ? `暂停中没接：${answer.paused.join("、")}` : "";
  if (answer.routed.length) console.log(`交给了：${answer.routed.join("、")}${paused && `；${paused}`}`);
  else console.log(paused ? `记下了，${paused}。` : "记下了，没有规则接它。");
}

async function backupCommand(args: string[]) {
  const { rest } = flags(args);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const target = path.resolve(rest[0] ?? path.join(HOME, "backups", stamp));
  const { backup } = await import("./backup.ts");
  const { files } = await backup(HOME, target);
  console.log(`备份好了：${target}\n  ${files.join("、")}\n里面有密钥，把它放到安全的地方；恢复要中台停下来。`);
}

async function restoreCommand(args: string[]) {
  const { named, rest } = flags(args);
  if (!rest[0]) return fail(RESTORE_USAGE);
  if (named.yes === undefined) {
    if (!process.stdin.isTTY) return fail("恢复会替换本机数据；确认后运行 agent-autoloop restore <目录> --yes");
    const answer = await askAtTerminal("恢复会替换本机的数据库、主密钥、配置、规则和 secrets.env，继续？[y/N] ");
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("没有恢复。");
      return;
    }
  }
  const { restore } = await import("./backup.ts");
  const { safety } = await restore(HOME, path.resolve(rest[0]));
  console.log(`恢复好了。原来的文件在 ${safety}。\n启动：agent-autoloop up 或 agent-autoloop service install`);
}

async function rulesCommand(args: string[]) {
  const { rest } = flags(args);
  if (rest[0] !== "explain" || rest.length > 2) return fail(TAKES.rules.usage);
  const file = rest[1] ? path.resolve(rest[1]) : RULES_FILE;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return fail(`读不到 ${file}：${(error as Error).message}`);
  }
  const { explainRules } = await import("./explain.ts");
  for (const line of explainRules(text, Date.now())) console.log(line);
}

async function tell(args: string[]) {
  const { named, rest } = flags(args);
  const config = readConfig();
  const matter = rest[0] ?? fail(TAKES.tell.usage);
  const words = readFileSync(0, "utf8").trim();
  if (!words) return fail("要说的话从标准输入传，不能为空。");
  const task = text(named.task);
  const secret = task ? config.worker?.key : config.source?.key;
  if (!secret) return fail(task ? "这台电脑不是接单程序" : "这台电脑上没有来源的密钥");
  const answer = await client(secret, config).tell({ key: matter, text: words, ...(task && { task }) });
  console.log(answer.duplicate ? "这件事已经说过了，这次没再发。" : "说了。");
}

async function ask(args: string[]) {
  const { named, rest } = flags(args);
  const task = text(named.task);
  if (!task || rest.length) return fail(TAKES.ask.usage);
  let question: unknown;
  try {
    question = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return fail("问题从标准输入传，是一段 JSON：和回执里的 ask 一样");
  }
  const config = readConfig();
  if (!config.worker) return fail("这台电脑不是接单程序");
  const answer = await client(config.worker.key, config).tell({ task, ask: question });
  console.log(answer.duplicate ? "同一件事还在等你回答，这次没再问。" : "问了。");
}

/** Only decimal digits as printed by the CLI. Number alone accepts exponents and can round an ID to another one. */
function positiveInteger(word: string | undefined, usage: string) {
  const id = Number(word);
  if (word === undefined || !/^[1-9][0-9]*$/.test(word) || !Number.isSafeInteger(id)) return fail(usage);
  return id;
}

async function why(args: string[]) {
  const { named, rest } = flags(args);
  if (rest.length !== 1) return fail(TAKES.why.usage);
  const id = positiveInteger(rest[0], TAKES.why.usage);
  const facts = await ownerClient().why(id);
  if (named.json !== undefined) return console.log(JSON.stringify(facts, null, 2));
  const { formatWhy } = await import("./why.ts");
  console.log(formatWhy(id, facts));
}

async function checkConformance(args: string[]) {
  const { named, rest } = flags(args);
  const file = text(named.config) ?? process.env.AGENT_AUTOLOOP_CONFORMANCE;
  if (!rest[0] || !file) return fail(TAKES.conformance.usage);
  const { conformance } = await import("../protocol/conformance.ts");
  console.log(JSON.stringify(await conformance(rest[0], JSON.parse(readFileSync(file, "utf8"))), null, 2));
}

async function stop(args: string[]) {
  const id = positiveInteger(args[0], "用法：agent-autoloop stop <第几轮>");
  await ownerClient().cancel(id);
  // One that's running may still finish and hand its work in: starting it over is for once it has stopped.
  console.log(
    "通知它停了。停下以后，它名下记下的事件不会再派发；要再做，等 agent-autoloop status 里这一轮显示「停了」，照那里的命令重新起一轮。",
  );
}

/** A command run right after starting the service would find no hub yet: this machine's is waited for, if it has one. */
async function waitForHub() {
  const config = readConfig();
  if (!config.hub) return;
  const answering = await untilAnswering(config.url);
  if (answering === false) {
    const log = serviceLogs();
    const last = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").slice(-5).join("\n") : "";
    console.error(`系统服务起了，但中台 20 秒内没有应答。看看日志：${log}${last ? `\n\n${last}` : ""}`);
  }
  // A login task asks for the user's limited token, and the built-in Administrator gets the full one all the same.
  const hub = answering && process.platform === "win32" ? runningUp() : null;
  if (hub !== null && aboveDesktop(hub)) {
    removeService();
    fail(
      "登录任务拉起的中台拿到了比你的桌面高的完整管理员权限，它派的每个 Agent 也会带着，所以没有装这个任务" +
        `（Windows 自带的 Administrator 账号会这样）。${startupInstead()}`,
    );
  }
}

/** fetch says only "fetch failed" when no hub answers; which hub, why and what to do are what a person can act on. */
function plainly(error: any): string {
  if (!(error instanceof TypeError && error.message === "fetch failed")) return error?.message ?? String(error);
  let url = "";
  try {
    url = readConfig().url;
  } catch {}
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const why = cause?.code ?? cause?.message;
  return (
    `连不上中台 ${url}${why ? `（${why}）` : ""}：中台没在运行，或者刚启动还没好。` +
    "在中台那台电脑上运行 agent-autoloop service install 启动它；刚装好、刚更新的等几秒再试。"
  );
}

async function service(args: string[]) {
  if (args[0] === "install") {
    // Installing over kept data comes here and not to init, and uninstalling took the links away.
    linkSkill();
    const told = leftToSystem();
    if (told) return console.log(told);
    installService();
    return waitForHub();
  }
  if (args[0] === "remove") return removeService();
  fail(TAKES.service.usage);
}

/** A plugin is a folder of its own under this install, named after its repository. */
function addPlugin(args: string[]) {
  const url = args[0] ?? fail(TAKES.add.usage);
  // A local repository on Windows is a backslashed path, often ending in one; addresses never hold a backslash.
  const separators = process.platform === "win32" ? /[/:\\]/ : /[/:]/;
  const name = url
    .replace(process.platform === "win32" ? /[/\\]+$/ : /\/$/, "")
    .split(separators)
    .at(-1)!
    .replace(/\.git$/, "")
    .toLowerCase();
  if (!/^[a-z][a-z0-9-]*$/.test(name))
    fail(`插件名字「${name}」不能用：只能用小写字母、数字和 -，规则里的 use 也写这个名字`);
  const plugins = path.join(HOME, "plugins");
  const installed = path.join(plugins, name);
  // Keep this bounded and short: Git for Windows still encounters MAX_PATH while copying hooks.
  const staging = path.join(HOME, `.p-${randomUUID().replaceAll("-", "").slice(0, 16)}`);
  // The clone no longer lands on an installed plugin, so Git can't say that one is in the way: say it before cloning.
  if (existsSync(installed)) fail(`插件「${name}」已经装在 ${installed}；要重装，先删掉这个文件夹。`);
  mkdirSync(plugins, { recursive: true });
  try {
    const clone = spawnSync("git", ["clone", "--", url, staging], { stdio: "inherit" });
    if (clone.status !== 0) throw new Error("clone failed");
    renameSync(staging, installed);
  } catch {
    rmSync(staging, { recursive: true, force: true });
    fail("安装失败。");
  }
  console.log(`已安装 ${name}。`);
}

async function update() {
  const { updateCode } = await import("./update.ts");
  const { changed, to } = updateCode(ROOT);
  const version = to ? `（${to}）` : "";
  if (!changed) return console.log(`已经是最新的${version}。`);
  const told = restartService();
  if (told === undefined) await waitForHub();
  console.log(`更新好了${version}。${told ?? ""}`);
}

async function askAtTerminal(question: string) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(question);
  terminal.close();
  return answer;
}

const [command, ...args] = process.argv.slice(2);
const commands: Record<string, () => unknown> = {
  mcp: async () => (await import("./mcp.ts")).mcp(),
  add: () => addPlugin(args),
  init: () => init(args),
  join: () => join(args),
  up: async () => (await import("../host/up.ts")).up(),
  try: () => tryIt(),
  status: () => status(flags(args).named),
  why: () => why(args),
  runs: () => runs(args),
  wakeups: () => wakeups(args),
  conformance: () => checkConformance(args),
  answer: () => answer(args),
  resolve: () => resolve(args),
  doctor,
  check: () => check(args),
  rules: () => rulesCommand(args),
  pause: () => pause(args),
  resume: () => resume(args),
  replay: () => replay(args),
  run: () => runNow(args),
  key: () => key(args),
  emit: () => emit(args),
  tell: () => tell(args),
  ask: () => ask(args),
  stop: () => stop(args),
  backup: () => backupCommand(args),
  restore: () => restoreCommand(args),
  update,
  uninstall: async () => {
    const { uninstall } = await import("./uninstall.ts");
    await uninstall(flags(args).named.yes !== undefined, process.stdin.isTTY ? askAtTerminal : null);
  },
  service: () => service(args),
  help: () => console.log(HELP),
  "--help": () => console.log(HELP),
  "-h": () => console.log(HELP),
  "--version": () => console.log(versionLine()),
};
if (!command || !commands[command]) {
  console.log(HELP);
  if (command) process.exit(1);
} else {
  if (TAKES[command]) refuseUnknownFlags(command === "resolve" ? args.slice(0, 1) : args, TAKES[command]);
  Promise.resolve()
    .then(commands[command])
    .catch((error) => fail(plainly(error)));
}
