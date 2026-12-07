/**
 * Entry for the daily `Paseo release` watcher workflow: starts the CLI in
 * `paseo-release-cli.ts`.
 */

import { runCli } from "./ci-io";
import { main } from "./paseo-release-cli";

runCli(main);
