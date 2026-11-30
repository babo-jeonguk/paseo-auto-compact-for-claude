/**
 * Announces new Paseo releases as issues on this repository: see `paseo-release.ts` for which ones.
 * `--dry-run` reads npm and the issues but only prints what it would post.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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

const TAGS_URL = "https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags";
const LABEL = "paseo-release";
// The registry answers this small document in well under a second; a stalled request should fail the
// run, which the next day's run repeats, rather than hold the job until its own timeout.
const REGISTRY_TIMEOUT_MS = 15_000;

// A gh CLI call that exited with an error: `args` is what was run, `stderr`
// what gh printed, and `cause` the failure the CLI reported.
export class GhCommandFailed extends Error {
  override readonly name = "GhCommandFailed";
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string, cause: Error) {
    super(`gh ${args[0]} ${args[1]} failed: ${stderr.trim() || cause.message}`, { cause });
    this.args = args;
    this.stderr = stderr;
  }
}
// The npm registry answered an error status to `url`.
export class RegistryError extends Error {
  override readonly name = "RegistryError";
  readonly status: number;
  readonly url: string;
  constructor(url: string, status: number) {
    super(`npm registry answered ${status}`);
    this.url = url;
    this.status = status;
  }
}

function gh(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new GhCommandFailed(args, stderr, error));
      else resolve(stdout);
    });
    child.stdin?.end(input ?? "");
  });
}

async function fetchTags(): Promise<DistTags> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS);
  let body: Record<string, unknown>;
  try {
    const response = await fetch(TAGS_URL, { signal: controller.signal });
    if (!response.ok) throw new RegistryError(TAGS_URL, response.status);
    body = (await response.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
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
