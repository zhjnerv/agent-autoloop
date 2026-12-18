// Repository-wide guardrails mechanized from contributor rules, ablation findings, and public OSS doc contracts.
// Failure cases: a workflow or composite action pins a GitHub Action by mutable tag instead of a 40-char SHA;
// package.json hardcodes a version instead of keeping versions on Git tags; a built-in plugin breaks the standard
// plugins/<name>/{agent,channel,source}.ts layout or is omitted from the READMEs; delivery checks out or clones PR code;
// a test file omits its opening failure-mode comment; a non-ASCII PowerShell script drops its UTF-8 BOM; a Markdown
// relative link or heading anchor breaks; a recipe directory is omitted from tests or user docs; a doc executed by tests
// is skipped as docs-only in scripts/ci-scope.sh; a competing root agent-rule file is added beside AGENTS.md;
// an archived internal spec is reintroduced; AGENTS.md re-adds eager full-protocol preloading; a doc path cited in
// production code/scripts/workflows goes missing; or docs/protocol.md drops a public anchor cited by external OSS docs.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const ENTRY_FILES = ["agent.ts", "channel.ts", "source.ts"];
const COMPETING_RULE_FILES = ["CLAUDE.md", "GEMINI.md", "CODEX.md", ".cursorrules", ".windsurfrules", ".clinerules"];

function walkFiles(dir: string, predicate: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        const rel = relative(ROOT, full).replaceAll("\\", "/");
        if (predicate(rel)) out.push(rel);
      }
    }
  }
  return out.sort();
}

function stripFencedCode(markdown: string) {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!fence) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fence = open[1][0].repeat(open[1].length);
        out.push("");
        continue;
      }
      out.push(line);
    } else {
      if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === "") fence = null;
      out.push("");
    }
  }
  return out.join("\n");
}

function githubSlug(heading: string) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function headingSlugs(markdown: string) {
  const counts = new Map<string, number>();
  const slugs = new Set<string>();
  for (const line of stripFencedCode(markdown).split("\n")) {
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const base = githubSlug(match[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

test("GitHub Actions in workflows and composite actions are pinned to a full 40-char commit SHA", () => {
  const files = [
    ...readdirSync(join(ROOT, ".github", "workflows"))
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `.github/workflows/${name}`),
    "plugins/delivery/action.yml",
  ];
  for (const file of files) {
    const lines = readFileSync(join(ROOT, file), "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#")) continue;
      const match = /(?:^|\s)uses:\s*([^\s#]+)/.exec(trimmed);
      if (!match) continue;
      const target = match[1].replace(/^['"]|['"]$/g, "");
      if (target.startsWith("./")) continue;
      assert.match(
        target,
        /@[0-9a-f]{40}$/,
        `${file}:${index + 1} must pin GitHub Action to a full 40-char SHA: ${target}`,
      );
    }
  }
});

test("version lives only on Git tags, never hardcoded in package.json", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal("version" in manifest, false, "package.json must not declare a version field; use Git tags");
});

test("every built-in plugin follows plugins/<id>/{agent,channel,source}.ts and is listed in both READMEs", () => {
  const entries = readdirSync(join(ROOT, "plugins"), { withFileTypes: true });
  const readmeZh = readFileSync(join(ROOT, "README.md"), "utf8");
  const readmeEn = readFileSync(join(ROOT, "README.en.md"), "utf8");
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      assert.ok(!entry.name.endsWith(".ts"), `stray file directly under plugins/: ${entry.name}`);
      continue;
    }
    assert.match(entry.name, /^[a-z][a-z0-9-]*$/, `invalid built-in plugin name: ${entry.name}`);
    const hasEntry = ENTRY_FILES.some((file) => existsSync(join(ROOT, "plugins", entry.name, file)));
    assert.ok(hasEntry, `plugins/${entry.name}/ must export agent.ts, channel.ts, or source.ts`);
    assert.ok(
      readmeZh.includes(`plugins/${entry.name}/`),
      `README.md must list built-in plugin plugins/${entry.name}/`,
    );
    assert.ok(
      readmeEn.includes(`plugins/${entry.name}/`),
      `README.en.md must list built-in plugin plugins/${entry.name}/`,
    );
  }
});

test("delivery plugin never checks out, switches, creates worktrees, or clones PR code", () => {
  const files = readdirSync(join(ROOT, "plugins", "delivery")).filter((name) => name.endsWith(".ts"));
  // Match git subcommand string literals or shell invocations without false-positiving on TS `switch (...)` or `structuredClone`.
  const forbiddenGitOp = /["'`](?:checkout|switch|worktree|clone)["'`]|\bgit\s+(?:checkout|switch|worktree|clone)\b/;
  for (const file of files) {
    const lines = readFileSync(join(ROOT, "plugins", "delivery", file), "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
      assert.doesNotMatch(
        trimmed,
        forbiddenGitOp,
        `plugins/delivery/${file}:${index + 1} must stay bare-store only: ${trimmed}`,
      );
    }
  }
});

test("every test file in tests/ starts with a // comment stating its failure modes", () => {
  const files = readdirSync(join(ROOT, "tests")).filter((name) => name.endsWith(".test.ts"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const firstLine = readFileSync(join(ROOT, "tests", file), "utf8").split(/\r?\n/, 1)[0] ?? "";
    assert.ok(
      firstLine.startsWith("//") && firstLine.slice(2).trim().length > 0,
      `tests/${file} must start with a // comment explaining the failure modes it guards`,
    );
  }
});

test("every PowerShell script with non-ASCII text begins with a UTF-8 BOM for PowerShell 5.1", () => {
  const scripts = walkFiles(ROOT, (rel) => rel.endsWith(".ps1"));
  assert.ok(scripts.length > 0);
  for (const rel of scripts) {
    const raw = readFileSync(join(ROOT, rel));
    const text = raw.toString("utf8");
    if (/[^\x00-\x7f]/.test(text)) {
      const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
      assert.ok(hasBom, `${rel} contains non-ASCII text and must begin with a UTF-8 BOM`);
    }
  }
});

test("all relative Markdown links and heading anchors across the repository resolve", () => {
  const mdFiles = walkFiles(ROOT, (rel) => rel.endsWith(".md"));
  const slugCache = new Map<string, Set<string>>();
  const slugsFor = (rel: string) => {
    let cached = slugCache.get(rel);
    if (!cached) {
      cached = headingSlugs(readFileSync(join(ROOT, rel), "utf8"));
      slugCache.set(rel, cached);
    }
    return cached;
  };
  for (const rel of mdFiles) {
    const cleaned = stripFencedCode(readFileSync(join(ROOT, rel), "utf8"));
    for (const match of cleaned.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const raw = match[1];
      if (/^(?:https?:|mailto:)/i.test(raw)) continue;
      const hash = raw.indexOf("#");
      const filePart = hash >= 0 ? raw.slice(0, hash) : raw;
      const anchor = hash >= 0 ? decodeURIComponent(raw.slice(hash + 1)) : "";
      const targetRel = filePart ? normalize(join(dirname(rel), filePart)).replaceAll("\\", "/") : rel;
      assert.ok(existsSync(join(ROOT, targetRel)), `${rel}: broken relative link -> ${raw} (${targetRel})`);
      if (anchor && targetRel.endsWith(".md")) {
        const slugs = slugsFor(targetRel);
        assert.ok(
          slugs.has(anchor.toLowerCase()),
          `${rel}: broken heading anchor -> ${raw} (anchor #${anchor} not found in ${targetRel})`,
        );
      }
    }
  }
});

test("every recipe in examples/recipes/ is covered by tests/recipes.test.ts and listed in READMEs and SKILL.md", () => {
  const recipeDirs = readdirSync(join(ROOT, "examples", "recipes"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(recipeDirs.length > 0);
  const recipesTest = readFileSync(join(ROOT, "tests", "recipes.test.ts"), "utf8");
  const readmeZh = readFileSync(join(ROOT, "README.md"), "utf8");
  const readmeEn = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const skill = readFileSync(join(ROOT, "skills", "agent-autoloop", "SKILL.md"), "utf8");
  for (const name of recipeDirs) {
    assert.ok(recipesTest.includes(`"${name}"`), `tests/recipes.test.ts must include recipe "${name}"`);
    assert.ok(
      readmeZh.includes(`examples/recipes/${name}/README.md`),
      `README.md must link examples/recipes/${name}/README.md`,
    );
    assert.ok(
      readmeEn.includes(`examples/recipes/${name}/README.md`),
      `README.en.md must link examples/recipes/${name}/README.md`,
    );
    assert.ok(skill.includes(name), `skills/agent-autoloop/SKILL.md must mention recipe "${name}"`);
  }
});

test("docs executed or installed by tests are never classified as docs-only skips in scripts/ci-scope.sh", () => {
  const scopeScript = readFileSync(join(ROOT, "scripts", "ci-scope.sh"), "utf8");
  // docs/plugins.md is read and executed by tests/example-plugins.test.ts; it must match kind=normal BEFORE docs/*.
  const pluginsIdx = scopeScript.indexOf("docs/plugins.md) kind=normal ;;");
  const docsWildIdx = scopeScript.indexOf("docs/* |");
  assert.ok(pluginsIdx >= 0 && docsWildIdx > pluginsIdx, "scripts/ci-scope.sh must route docs/plugins.md to normal");
  // skills/agent-autoloop/SKILL.md and examples/recipes/* must not appear in any kind=docs arm.
  for (const line of scopeScript.split(/\r?\n/)) {
    if (!line.includes("kind=docs")) continue;
    assert.doesNotMatch(
      line,
      /skills\/|examples\//,
      `scripts/ci-scope.sh must not skip tested skills/recipes: ${line}`,
    );
  }
});

test("no competing root agent-rule files exist beside AGENTS.md", () => {
  for (const file of COMPETING_RULE_FILES) {
    assert.equal(existsSync(join(ROOT, file)), false, `do not add competing root rule file ${file}; use AGENTS.md`);
  }
});

test("archived internal docs are not reintroduced and AGENTS.md does not eagerly preload large reference specs", () => {
  assert.equal(
    existsSync(join(ROOT, "docs", "state-machines.md")),
    false,
    "docs/state-machines.md was retired and archived; keep state invariants in code and tests",
  );
  const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  assert.doesNotMatch(
    agents,
    /docs\/protocol\.md|docs\/architecture(?:\.en)?\.svg/,
    "AGENTS.md must not eagerly preload docs/protocol.md or architecture SVGs into every contributor run",
  );
});

test("repo-local doc paths cited in production code, scripts, and workflows exist", () => {
  const roots = ["bin", "cli", "host", "kernel", "plugins", "protocol", "worker", "scripts", ".github"];
  const docRefRe = /\b((?:docs|skills)\/[A-Za-z0-9_./-]+\.(?:md|svg))\b/g;
  for (const dir of roots) {
    for (const rel of walkFiles(join(ROOT, dir), (file) => /\.(?:ts|sh|yml|yaml|ps1)$/.test(file))) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      for (const match of text.matchAll(docRefRe)) {
        const ref = match[1];
        if (ref.includes("*")) continue;
        assert.ok(existsSync(join(ROOT, ref)), `${rel} cites missing repo doc ${ref}`);
      }
    }
  }
});

test("public docs/protocol.md retains all externally-referenced OSS section anchors", () => {
  const slugs = headingSlugs(readFileSync(join(ROOT, "docs", "protocol.md"), "utf8"));
  for (const anchor of ["来源把世界变成事件", "本人看全局回答结案停止", "一致性和复现", "历史增长实测", "版本与兼容"]) {
    assert.ok(slugs.has(anchor), `docs/protocol.md must retain public anchor #${anchor}`);
  }
});
