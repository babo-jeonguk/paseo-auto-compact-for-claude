/**
 * Entry for the weekly `Claude Code update` workflow and the `npm run
 * claude-code-update` script: starts the CLI in `claude-code-update-cli.ts`.
 */

import { runCli } from "./ci-io";
import { main } from "./claude-code-update-cli";

runCli(main);
