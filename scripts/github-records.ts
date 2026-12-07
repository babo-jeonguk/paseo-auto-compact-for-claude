/**
 * Pure helpers for the records the Actions bot keeps on GitHub: the JSON a `gh`
 * call prints, and the REST pages of issues, comments and pulls. The trusted
 * texts are the body of an issue the Actions bot opened and the comments it
 * posted on that issue; each version marker is written in one post (the issue
 * or one comment), and the author decides trust. No I/O.
 */

import { z } from "zod";

// A `gh` read printed something that is not JSON or does not match the expected schema.
export class InvalidGhPayload extends Error {
  override readonly name = "InvalidGhPayload";
  readonly command: string;
  readonly field: string;
  constructor(command: string, field: string) {
    super(`invalid gh payload for ${command}: ${field}`);
    this.command = command;
    this.field = field;
  }
}

// A `gh api` read printed something that is not JSON; `command` names the read
// (`issues`, `comments` or `pulls`) the error reports.
export function parseGhJson(output: string, command: string): unknown {
  try {
    return JSON.parse(output);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidGhPayload(command, "json");
    throw error;
  }
}

// How the REST API names the Actions bot: `user.login` and `user.type`, verified
// on this repository's issue #65 (`{"login":"github-actions[bot]","type":"Bot"}`).
export const BOT_LOGIN = "github-actions[bot]";
export const BOT_TYPE = "Bot";

const userSchema = z.object({ login: z.string(), type: z.string() });

// The only author rule: the Actions bot, not any bot and not a user reusing its
// name; a missing author (a deleted account) is not the bot.
function isBot(user: z.infer<typeof userSchema> | null): boolean {
  return user !== null && user.login === BOT_LOGIN && user.type === BOT_TYPE;
}

// A body GitHub leaves out or sends as `null` reads as no text.
const asText = (body: string | null | undefined): string => body ?? "";

// Issues and comments carry an author and a body. REST allows a deleted author
// (`user: null`, never the bot) and an omitted body.
const authoredFields = { body: z.string().nullish().transform(asText), user: userSchema.nullable() };

// `gh api --paginate --slurp` wraps each page's array in one outer array.
const issuePagesSchema = z.array(
  z.array(z.object({ number: z.number().int().positive(), ...authoredFields, pull_request: z.unknown().optional() })),
);

const commentPagesSchema = z.array(z.array(z.object(authoredFields)));

// The pulls endpoint always sends `body`, `null` when the description is empty.
const pullPagesSchema = z.array(
  z.array(z.object({ number: z.number().int().positive(), body: z.string().nullable().transform(asText) })),
);

/** The issues the Actions bot opened, in order; pull requests and anyone else's issues are not records. */
export function parseIssuePages(raw: unknown): Array<{ number: number; body: string }> {
  const parsed = issuePagesSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidGhPayload("issues", "root");
  return parsed.data
    .flat()
    .filter((item) => item.pull_request === undefined && isBot(item.user))
    .map(({ number, body }) => ({ number, body }));
}

/** The bodies of the comments the Actions bot posted, in order across pages. */
export function parseCommentPages(raw: unknown): string[] {
  const parsed = commentPagesSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidGhPayload("comments", "root");
  return parsed.data
    .flat()
    .filter((item) => isBot(item.user))
    .map((item) => item.body);
}

/** Pull requests, in order. */
export function parsePullPages(raw: unknown): Array<{ number: number; body: string }> {
  const parsed = pullPagesSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidGhPayload("pulls", "root");
  return parsed.data.flat();
}

/** The trusted texts of one bot issue, read together: its body first, then the bot's comments on it. */
export interface BotRecord {
  number: number;
  texts: string[];
}
