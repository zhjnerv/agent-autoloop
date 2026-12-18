// `agent-autoloop update`: what came from the public repository follows its releases, which have passed every check, not main,
// which may not have yet. A copy from anywhere else follows that place. install.sh decides the same way, or an update would
// fail on a copy it had moved.
import { spawnSync } from "node:child_process";

const PUBLISHED_PATH = "KKKKhazix/agent-autoloop";
const RELEASE = /refs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/;

function publishedRemote(remote: string) {
  const normalized = remote
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  return [
    `https://github.com/${PUBLISHED_PATH}`,
    `git@github.com:${PUBLISHED_PATH}`,
    `ssh://git@github.com/${PUBLISHED_PATH}`,
  ].includes(normalized);
}

function git(root: string, ...args: string[]) {
  const done = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (done.status !== 0) throw new Error(`git ${args[0]} 没成功：${done.stderr?.trim() || done.error?.message}`);
  return done.stdout.trim();
}

function latestRelease(root: string) {
  const origin = spawnSync("git", ["-C", root, "config", "--get", "remote.origin.url"], { encoding: "utf8" });
  if (!publishedRemote(origin.stdout ?? "")) return null;
  const releases = git(root, "ls-remote", "--refs", "--tags", "origin", "v*")
    .split("\n")
    .flatMap((line) => {
      const found = RELEASE.exec(line);
      return found ? [{ tag: found[1], version: found.slice(2).map(Number) }] : [];
    });
  const newer = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  return releases.sort((a, b) => newer(a.version, b.version)).at(-1)?.tag ?? null;
}

/** Brings this copy up to date. `to` is the release it's now at, if it follows releases. */
export function updateCode(root: string) {
  const before = git(root, "rev-parse", "HEAD");
  const to = latestRelease(root);
  if (to) {
    git(root, "fetch", "--quiet", "--depth", "1", "origin", `refs/tags/${to}:refs/tags/${to}`);
    git(root, "checkout", "--quiet", "--detach", to);
  } else git(root, "pull", "--quiet", "--ff-only");
  return { changed: git(root, "rev-parse", "HEAD") !== before, to };
}
