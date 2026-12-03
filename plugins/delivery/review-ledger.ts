import { createHash } from "node:crypto";
import type { Finding } from "./review.ts";

const SECTION = "## Codex 审查";
const ROUND = /^第 (\d+) 轮（([^）\n]+)，([a-z]+(?: \+ [a-z]+)*)，审到 ([0-9a-f]{7,40})）：/gm;
const ITEM = /^(\d+)\. /;

function section(body: string) {
  return /^## Codex 审查(?:\n|$(?![\s\S]))([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(body);
}

export function ledger(description: string | null | undefined) {
  const body = (description ?? "").replaceAll("\r\n", "\n");
  const match = section(body);
  const record = match?.[1] ?? "";
  const matches = [...record.matchAll(ROUND)];
  const rounds = matches.map(([, number, signature, effort, head], index) => {
    const text = record.slice(matches[index].index, matches[index + 1]?.index).trim();
    return {
      number: Number(number),
      signature,
      effort,
      head,
      text,
      // Only blocking findings are numbered; a suggestion is a bullet with nothing to handle.
      blocking: text.split("\n").filter((line) => ITEM.test(line)).length,
      // Bind all earlier rounds too. Removing an old finding must invalidate the latest proof.
      digest: createHash("sha256")
        .update(
          record
            .slice(0, matches[index + 1]?.index)
            .replace(/^   处理：[^\n]*$/gm, "   处理：")
            .trim(),
        )
        .digest("hex"),
    };
  });
  const waiting = new Map<number, boolean>();
  let current: number | undefined;
  for (const line of record.split("\n")) {
    const item = ITEM.exec(line);
    if (item) {
      current = Number(item[1]);
      waiting.set(current, true);
    } else if (line.startsWith("第 ") && line.includes(" 轮（")) {
      current = undefined;
    } else if (current !== undefined) {
      const handled = /^ +处理：(.*)$/.exec(line);
      if (handled) waiting.set(current, !handled[1].trim());
    }
  }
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

/** Two rounds in a row left blocking findings: the second checked the first's fixes and still found some. */
export const stalled = (current: ReturnType<typeof ledger>) =>
  current.rounds.length >= 2 && current.rounds.slice(-2).every((round) => round.blocking > 0);

const CAPPED = "已经审了两轮仍有挡上线的问题，不再审第三轮";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export function renderRound(
  current: ReturnType<typeof ledger>,
  signature: string,
  effort: string[],
  head: string,
  findings: Finding[],
) {
  const header = `第 ${current.rounds.length + 1} 轮（${signature}，${effort.join(" + ")}，审到 ${head}）：`;
  if (!findings.length) return `${header}没有发现问题。`;
  const blocking = findings.filter((finding) => finding.level === "block");
  const suggestions = findings.filter((finding) => finding.level === "suggest");
  return [
    `${header}挡上线 ${blocking.length} 条，建议 ${suggestions.length} 条。`,
    ...(blocking.length && current.rounds.at(-1)?.blocking
      ? [`\n${CAPPED}：每条修好或在“处理：”后写明不改的理由，推新提交重交，检查通过就合并上线。`]
      : []),
    ...blocking.map(({ title, how, text }, index) => {
      const body = `怎么发生：${how}\n${text}`
        .replaceAll("\r\n", "\n")
        .split("\n")
        .map((line) => (line ? `   ${line}` : ""))
        .join("\n");
      return `\n${current.numbered + index + 1}. **${oneLine(title)}**\n\n${body}\n\n   处理：`;
    }),
    ...(suggestions.length
      ? [
          "\n建议（不挡上线）：\n",
          ...suggestions.map(
            ({ title, how, text }) =>
              `- **${oneLine(title)}**：${oneLine(how).replace(/[。.]$/, "")}。${oneLine(text)}`,
          ),
        ]
      : []),
  ].join("\n");
}
