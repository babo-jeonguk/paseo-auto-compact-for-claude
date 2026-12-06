/**
 * CLI runner for the weekly `Claude Code update` workflow:
 * - `select [--min-age-days <N>] [--force] [--github-output <path>]`
 * - `report --candidate <ver> --pinned <ver> --result <success|failure|cancelled|skipped> --run-url <url> [--dry-run]`
 */

export class MissingArgument extends Error {
  override readonly name = "MissingArgument";
  readonly argument: string;
  constructor(argument: string) {
    super(`missing required argument: ${argument}`);
    this.argument = argument;
  }
}

export class UnknownOption extends Error {
  override readonly name = "UnknownOption";
  readonly option: string;
  constructor(option: string) {
    super(`unknown option: ${option}`);
    this.option = option;
  }
}

export class UnknownSubcommand extends Error {
  override readonly name = "UnknownSubcommand";
  readonly subcommand: string;
  constructor(subcommand: string) {
    super(`unknown subcommand: ${subcommand}`);
    this.subcommand = subcommand;
  }
}

export class InvalidMinAgeDays extends Error {
  override readonly name = "InvalidMinAgeDays";
  readonly value: string;
  constructor(value: string) {
    super(`invalid --min-age-days value: ${value}`);
    this.value = value;
  }
}

export class InvalidSimulationResult extends Error {
  override readonly name = "InvalidSimulationResult";
  readonly value: string;
  constructor(value: string) {
    super(`invalid --result value: ${value}`);
    this.value = value;
  }
}

async function main(): Promise<void> {
  throw new TypeError("not implemented");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
