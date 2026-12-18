// What's waiting for delivery, as events: each labelled item, with an id that stays the same until something changes.
import { shortName, itemSubject } from "../../worker/contract.ts";
import { pagesTogether, readTogether } from "./github.ts";
import { hasLabel, unattendedFailure } from "./handoff.ts";
import { pendingEvents } from "./input.ts";

// Every question goes out with the others it doesn't depend on: one at a time took over twenty seconds for four
// repositories, which each handed-over change then waited behind.
export async function poll(repo: string, dispatch = false) {
  const order = dispatch ? "&sort=created&direction=asc" : "";
  const labelled = async (label: string) => {
    const issues = await pagesTogether(repo, `issues?state=all&labels=${label}&per_page=100${order}`);
    const rows = await Promise.all(
      issues.map(async (issue) => {
        if (!issue.pull_request && issue.state !== "open") return null;
        const [events, pr] = await Promise.all([
          pagesTogether(repo, `issues/${issue.number}/events?per_page=100`),
          issue.pull_request ? readTogether(repo, `pulls/${issue.number}`) : null,
        ]);
        if (!dispatch && pr?.state === "closed" && !pr.merged_at) return null;
        const marked = events.filter((event) => event.event === "labeled" && event.label?.name === label).at(-1);
        return {
          number: issue.number as number,
          head: (pr?.head.sha ?? "") as string,
          // One item without a readable record must not hold up the others.
          labelEvent: (marked?.id ?? 0) as number,
          kind: pr ? "pull_request" : "issues",
        };
      }),
    );
    return rows.filter((row) => row !== null);
  };
  const unacknowledged = async () => {
    const issues = await pagesTogether(repo, "issues?state=all&labels=deliver-attended&per_page=100");
    const found = await Promise.all(
      issues.map(async (issue) => {
        if (!issue.pull_request || hasLabel(issue, "deliver")) return null;
        const pr = await readTogether(repo, `pulls/${issue.number}`);
        if (pr.state === "closed" && !pr.merged_at) return null;
        if (!hasLabel(pr, "deliver-attended") || hasLabel(pr, "deliver")) return null;
        const { statuses } = await readTogether(repo, `commits/${pr.head.sha}/status?per_page=100`);
        const failure = statuses.find((item: any) => item.context === "delivery");
        if (!unattendedFailure(pr.labels, failure)) return null;
        return {
          id: `${itemSubject(repo, issue.number)}:unacknowledged:${failure.id}:${pr.head.sha}`,
          type: typeOf("unacknowledged"),
          subject: itemSubject(repo, issue.number),
          link: pr.html_url as string,
        };
      }),
    );
    return found.filter((event) => event !== null);
  };
  // The repository's name is cut, for each kind on its own, only when the type would pass the protocol's 64 characters.
  const typeOf = (kind: string) =>
    `delivery.${shortName(repo.toLowerCase().replace("/", "."), 54 - kind.length)}.${kind}`;
  const [delivering, asking, unread] = await Promise.all([
    labelled("deliver"),
    labelled("ask-owner"),
    dispatch ? unacknowledged() : [],
  ]);
  const events = pendingEvents(repo, [...delivering, ...asking]);
  if (!dispatch) return events;
  const pending = events.map((event) => ({
    ...event,
    type: typeOf(event.type === "pull_request.labeled" ? "pr" : "issue"),
  }));
  return [...pending, ...unread];
}

if (import.meta.main) {
  const [, , first, ...rest] = process.argv;
  const dispatch = first === "--dispatch";
  const repos = dispatch ? rest : [first];
  if (!repos.length) throw new Error("请指定至少一个 owner/name 仓库");
  const results = await Promise.allSettled(repos.map((repo) => poll(repo, dispatch)));
  const lists = results.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    if (!dispatch) throw result.reason;
    console.error(`${repos[index]} 的交付标签暂时读不到，下轮再查`);
    return [];
  });
  // A receipt takes 100 events. The repositories take turns, so however much one has waiting, the others still get in;
  // within one, the oldest go first and the rest come as those are dealt with.
  const events: (typeof lists)[number] = [];
  for (let turn = 0; events.length < 100 && lists.some((list) => turn < list.length); turn++) {
    for (const list of lists) if (turn < list.length && events.length < 100) events.push(list[turn]);
  }
  console.log(`看过了，${events.length} 件待处理\n\`\`\`agent-autoloop\n${JSON.stringify({ events })}\n\`\`\``);
}
