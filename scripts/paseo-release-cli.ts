/**
 * CLI for the daily `Paseo release` watcher; `watch-paseo-release.ts` is the
 * entry the workflow starts. Announces new Paseo releases as issues on this
 * repository: see `paseo-release.ts` for which ones.
 * `--dry-run` reads npm and the issues but only prints what it would post.
 */
import {
  REGISTRY_TIMEOUT_MS,
  ensureLabel,
  fetchRegistryJson,
  gh,
  listBotRecords,
  readSimulationDependencies,
} from "./ci-io";
import {
  commentBody,
  issueBody,
  issueTitle,
  newestTested,
  parseDistTags,
  planActions,
  readIssue,
  type DistTags,
  type WatchIssue,
} from "./paseo-release";
import { waitAll } from "../shared/wait-all";

const TAGS_URL = "https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags";
const LABEL = "paseo-release";

async function fetchTags(): Promise<DistTags> {
  const tags = parseDistTags(await fetchRegistryJson(TAGS_URL, REGISTRY_TIMEOUT_MS), TAGS_URL);
  return { latest: tags.latest, beta: tags.beta };
}

async function readTested(): Promise<string> {
  return newestTested(await readSimulationDependencies());
}

// Closed issues still stop a line from being announced again; there is about
// one issue per Paseo line, so reading them all is cheap.
async function readIssues(): Promise<WatchIssue[]> {
  return (await listBotRecords(LABEL, "all")).flatMap((record) => readIssue(record.number, record.texts) ?? []);
}

export async function main(argv: string[]): Promise<void> {
  const dryRun = argv.includes("--dry-run");
  const owner = process.env.GITHUB_REPOSITORY_OWNER || undefined;
  const [tags, tested, issues] = await waitAll([fetchTags(), readTested(), readIssues()]);
  const actions = planActions(tags, tested, issues);
  console.log(JSON.stringify({ tags, tested, issues, actions }));
  if (dryRun) return;
  for (const action of actions) {
    if (action.kind === "open") {
      await ensureLabel(LABEL, "0366d6", "New Paseo releases");
      const body = issueBody(action.line, action.version, tested, owner);
      console.log(await gh(["issue", "create", "--title", issueTitle(action.line), "--label", LABEL, "--body-file", "-"], body));
    } else {
      console.log(await gh(["issue", "comment", String(action.issue), "--body-file", "-"], commentBody(action.version, owner)));
    }
  }
}
