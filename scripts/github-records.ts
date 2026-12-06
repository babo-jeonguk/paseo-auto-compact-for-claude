/**
 * Pure helpers for the records the Actions bot keeps on GitHub: the JSON a `gh`
 * call prints, the bot-authored issues that hold version markers, and the
 * marker line a later version appends to a record body. No I/O.
 */

import { z } from "zod";

// A `gh` JSON response did not match the expected schema.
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

// `gh … --json` printed something that is not JSON; `command` is the gh call.
export function parseGhJson(output: string, command: string): unknown {
  try {
    return JSON.parse(output);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidGhPayload(command, "json");
    throw error;
  }
}

// The author form `gh … --json author` prints for an issue or pull request the
// Actions bot opened: `{"is_bot":true,"login":"app/github-actions"}`.
export const BOT_LOGIN = "app/github-actions";

export interface BotIssue {
  number: number;
  body: string;
}

const botIssuesSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    body: z.string(),
    author: z.object({ login: z.string(), is_bot: z.boolean() }),
  }),
);

/** The issues the Actions bot opened; anyone else's issue is not an automation record. */
export function parseBotIssues(raw: unknown): BotIssue[] {
  const parsed = botIssuesSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidGhPayload("issue list", "root");
  return parsed.data
    .filter((issue) => issue.author.is_bot && issue.author.login === BOT_LOGIN)
    .map(({ number, body }) => ({ number, body }));
}

/**
 * Appends `marker` as the last line of a record body. The body is a record only
 * the bot (or a maintainer) can edit; the read-modify-write window is seconds,
 * so a concurrent maintainer edit can be lost (accepted).
 */
export function appendMarker(body: string, marker: string): string {
  const trimmed = body.trimEnd();
  return trimmed === "" ? `${marker}\n` : `${trimmed}\n${marker}\n`;
}
