import { createHash } from "node:crypto";
import type { Finding } from "./review.ts";

const SECTION = "## Codex 审查";
const ROUND = /^第 (\d+) 轮(复核)?（([^）\n]+)，([a-z]+(?: \+ [a-z]+)*)，审到 ([0-9a-f]{7,40})）：/gm;
const ITEM = /^(\d+)\. /;
const isRoundLine = (line: string) => /^第 \d+ 轮(?:复核)?（/.test(line);
const isLowHeader = (line: string) => /^(?:低风险|建议)（/.test(line);
const CHOICES = "已修改 / 不采纳 / 误报";
function decision(reply: string, structured: boolean) {
  const choice = /^(已修改|不采纳|误报)[\s，,:：]+(?=[^\s，,:：/])[\s\S]*[\p{L}\p{N}]/u.exec(reply)?.[1];
  if (choice || !reply || structured) return choice;
  // Preserve prior signed rounds. Ambiguous legacy replies still require a pushed fix.
  return /^不改(?:[，,:：]|\s)/.test(reply) ? "不采纳" : "已修改";
}

function section(body: string) {
  return /^## Codex 审查[ \t]*(?:\n|$(?![\s\S]))([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(body);
}

/** Normalize editable 处理： answers (including multi-line replies and minor whitespace changes) while keeping every
 * finding's title, how, text, low-risk items, and round headers strictly bound to the digest. */
function normalizeForDigest(slice: string) {
  const lines = slice.split("\n");
  const out: string[] = [];
  let inHandling = false;
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/g, "");
    if (inHandling) {
      if (ITEM.test(line) || isLowHeader(line) || isRoundLine(line)) {
        inHandling = false;
        out.push(line);
      }
      continue;
    }
    if (/^[ \t]+处理：/.test(line)) {
      out.push("   处理：");
      inHandling = true;
      continue;
    }
    out.push(line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function ledger(description: string | null | undefined) {
  const body = (description ?? "").replaceAll("\r\n", "\n");
  const match = section(body);
  const record = match?.[1] ?? "";
  const matches = [...record.matchAll(ROUND)];
  const waiting = new Map<number, boolean>();
  const rounds = matches.map(([, number, recheck, signature, effort, head], index) => {
    const text = record.slice(matches[index].index, matches[index + 1]?.index).trim();
    const prefix = record.slice(0, matches[index + 1]?.index);
    const handlings = new Map<number, string>();
    const duplicates = new Set<number>();
    const titles = new Map<number, string>();
    let itemNum: number | undefined;
    let inReply = false;
    for (const line of text.split("\n")) {
      const m = ITEM.exec(line);
      if (m) {
        itemNum = Number(m[1]);
        handlings.set(itemNum, "");
        titles.set(itemNum, line.slice(m[0].length));
        inReply = false;
      } else if (isRoundLine(line) || isLowHeader(line)) {
        itemNum = undefined;
        inReply = false;
      } else if (itemNum !== undefined) {
        const h = /^ +处理：(.*)$/.exec(line);
        if (h) {
          if (inReply) duplicates.add(itemNum);
          inReply = true;
          handlings.set(itemNum, h[1].trim());
        } else if (inReply && line.trim()) {
          handlings.set(itemNum, `${handlings.get(itemNum) ?? ""}\n${line.trim()}`.trim());
        }
      }
    }
    const structured = text.split(/\n\d+\. /, 1)[0].includes(CHOICES);
    const claimedFixed: number[] = [];
    for (const [number, reply] of handlings) {
      const answer = duplicates.has(number) ? undefined : decision(reply, structured);
      waiting.set(number, !answer);
      if (answer === "已修改") claimedFixed.push(number);
    }
    return {
      number: Number(number),
      kind: (recheck ? "recheck" : "review") as "review" | "recheck",
      signature,
      effort,
      head,
      text,
      // High and medium findings are numbered and require the lead agent's decision; low findings are bulleted only.
      actionable: handlings.size,
      claimedFixed,
      // Each numbered item's heading line, as the record shows it: "**[中] path:line and the problem**".
      titles,
      // Bind all earlier rounds too. Removing or editing an old finding invalidates the latest proof, while
      // multi-line 处理： replies and trailing spaces do not trigger false tampering rejections.
      digest: createHash("sha256").update(normalizeForDigest(prefix)).digest("hex"),
      legacyDigest: createHash("sha256")
        .update(prefix.replace(/^   处理：[^\n]*$/gm, "   处理：").trim())
        .digest("hex"),
    };
  });
  return {
    body,
    record: record.trim(),
    rounds,
    author: match ? (body.slice(0, match.index) + body.slice(match.index + match[0].length)).trim() : body.trim(),
    unhandled: [...waiting].filter(([, pending]) => pending).map(([item]) => item),
    numbered: Math.max(0, ...waiting.keys()),
    append(text: string) {
      if (!match) return `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${SECTION}\n\n${text}\n`;
      const end = match.index + match[0].length;
      const rest = body.slice(end);
      return `${body.slice(0, end).trimEnd()}\n\n${text}\n${rest ? `\n${rest}` : ""}`;
    },
  };
}

/** A fix recheck has already run (or a legacy PR already went through two actionable rounds): no further review round. */
export const recheckDone = (current: ReturnType<typeof ledger>) =>
  current.rounds.some((round) => round.kind === "recheck") ||
  (current.rounds.length >= 2 && current.rounds.slice(-2).every((round) => round.actionable > 0));

const LEAD_DECIDES = "审查器只列清单。请负责人逐条核实高、中风险条目。";
const RECHECK_DONE = "复核清单已出，不再进行下一轮审查。";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export function renderRound(
  current: ReturnType<typeof ledger>,
  signature: string,
  effort: string[],
  head: string,
  findings: Finding[],
  options: { recheck?: boolean } = {},
) {
  const kind = options.recheck ? "复核" : "";
  const header = `第 ${current.rounds.length + 1} 轮${kind}（${signature}，${effort.join(" + ")}，审到 ${head}）：`;
  if (!findings.length) return `${header}没有发现问题。`;
  const high = findings.filter((finding) => finding.level === "high");
  const medium = findings.filter((finding) => finding.level === "medium");
  const low = findings.filter((finding) => finding.level === "low");
  const actionable = [...high, ...medium];
  return [
    `${header}高风险 ${high.length} 条，中风险 ${medium.length} 条，低风险 ${low.length} 条。`,
    ...(actionable.length
      ? [
          `\n${options.recheck ? RECHECK_DONE : LEAD_DECIDES}处理栏请选择「${CHOICES}」之一，空格后写明改动或理由。承诺修改须推送修复提交。`,
        ]
      : []),
    ...actionable.map(({ level, title, how, text }, index) => {
      const tag = level === "high" ? "高" : "中";
      const body = `怎么发生：${how}\n${text}`
        .replaceAll("\r\n", "\n")
        .split("\n")
        .map((line) => (line ? `   ${line}` : ""))
        .join("\n");
      return `\n${current.numbered + index + 1}. **[${tag}] ${oneLine(title)}**\n\n${body}\n\n   处理：`;
    }),
    ...(low.length
      ? [
          "\n低风险（仅供参考，不强制处理）：\n",
          ...low.map(
            ({ title, how, text }) =>
              `- **${oneLine(title)}**：${oneLine(how).replace(/[。.]$/, "")}。${oneLine(text)}`,
          ),
        ]
      : []),
  ].join("\n");
}
