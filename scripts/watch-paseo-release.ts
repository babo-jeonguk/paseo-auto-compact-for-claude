/**
 * Announces new Paseo releases as issues on this repository: see `paseo-release.ts` for which ones.
 * `--dry-run` reads npm and the issues but only prints what it would post.
 */
import { readFile } from "node:fs/promises";
import { REGISTRY_TIMEOUT_MS, fetchRegistryJson, gh } from "./ci-io";
import {
  commentBody,
  issueBody,
  issueTitle,
  newestTested,
  planActions,
  readIssue,
  type DistTags,
  type WatchIssue,
} from "./paseo-release";

export { GhCommandFailed, RegistryError } from "./ci-io";

const TAGS_URL = "https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags";
const LABEL = "paseo-release";

async function fetchTags(): Promise<DistTags> {
  const body = (await fetchRegistryJson(TAGS_URL, REGISTRY_TIMEOUT_MS)) as Record<string, unknown>;
  const tag = (name: string) => (typeof body[name] === "string" ? body[name] : undefined);
  return { latest: tag("latest"), beta: tag("beta") };
}

async function readTested(): Promise<string> {
  const url = new URL("../tests/simulation/package.json", import.meta.url);
  const pkg = JSON.parse(await readFile(url, "utf8")) as { dependencies?: Record<string, string> };
  return newestTested(pkg.dependencies ?? {});
}

async function readIssues(): Promise<WatchIssue[]> {
  const listed = JSON.parse(
    await gh(["issue", "list", "--state", "all", "--label", LABEL, "--limit", "200", "--json", "number,body,comments"]),
  ) as Array<{ number: number; body: string; comments: Array<{ body: string }> }>;
  return listed.flatMap((issue) => {
    const read = readIssue(issue.number, [issue.body, ...issue.comments.map((comment) => comment.body)]);
    return read ? [read] : [];
  });
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const owner = process.env.GITHUB_REPOSITORY_OWNER || undefined;
  const [tags, tested, issues] = await Promise.all([fetchTags(), readTested(), readIssues()]);
  const actions = planActions(tags, tested, issues);
  console.log(JSON.stringify({ tags, tested, issues, actions }));
  if (dryRun) return;
  for (const action of actions) {
    if (action.kind === "open") {
      await gh(["label", "create", LABEL, "--color", "0366d6", "--description", "New Paseo releases", "--force"]);
      const body = issueBody(action.line, action.version, tested, owner);
      console.log(await gh(["issue", "create", "--title", issueTitle(action.line), "--label", LABEL, "--body-file", "-"], body));
    } else {
      console.log(await gh(["issue", "comment", String(action.issue), "--body-file", "-"], commentBody(action.version, owner)));
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
