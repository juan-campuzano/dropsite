import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { deploy } from "./commands/deploy.js";
import { init } from "./commands/init.js";
import { login, logout } from "./commands/login.js";
import { ls, rm } from "./commands/sites.js";
import type { GlobalOptions } from "./context.js";
import { CliError, EXIT, usageError } from "./errors.js";
import type { CliIo } from "./io.js";
import { Output } from "./output.js";

export const USAGE = `Usage: dropsite <command> [options]

Commands:
  login [--with-token]        Store the API URL and an access token
  logout                      Forget the stored token
  init [name] [--force]       Claim a site name and prepare this folder
  deploy [folder] [--site N]  Deploy a folder and print its URL
  ls                          List your sites
  rm <name> [--yes]           Delete a site

Options:
  --api-url URL   API base URL ending in /v1 (or DROPSITE_API_URL)
  --json          Print one JSON object on stdout
  -h, --help      Show help
  --version       Show the version

Environment: DROPSITE_API_URL, DROPSITE_TOKEN, NO_COLOR.
`;

const COMMAND_OPTIONS = {
  login: ["with-token"],
  logout: [],
  init: ["force"],
  deploy: ["site"],
  ls: [],
  rm: ["yes"],
} as const;
type Command = keyof typeof COMMAND_OPTIONS;

export function version(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    return pkg.version;
  } catch {
    return "unknown";
  }
}

/** Runs the CLI and returns its exit code. Never calls process.exit. */
export async function run(argv: string[], io: CliIo): Promise<number> {
  const wantsJson = argv.includes("--json");
  const out = new Output(io, wantsJson);
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        "api-url": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
        "with-token": { type: "boolean" },
        force: { type: "boolean" },
        yes: { type: "boolean" },
        site: { type: "string" },
      },
    });
    if (values.version) {
      io.stdout(`${version()}\n`);
      return EXIT.ok;
    }
    const [command, ...rest] = positionals;
    if (values.help || command === "help") {
      io.stdout(USAGE);
      return EXIT.ok;
    }
    if (!command) throw usageError("No command given.");
    if (!(command in COMMAND_OPTIONS))
      throw usageError(`Unknown command "${command}".`);
    const allowed = new Set<string>([
      "api-url",
      "json",
      ...COMMAND_OPTIONS[command as Command],
    ]);
    for (const [flag, value] of Object.entries(values)) {
      if (value !== undefined && !allowed.has(flag))
        throw usageError(`${command} does not take --${flag}.`);
    }
    const global: GlobalOptions = {
      apiUrl: values["api-url"],
      json: Boolean(values.json),
    };

    switch (command as Command) {
      case "login":
        if (rest.length > 0) throw usageError("login takes no arguments.");
        return await login(io, out, global, {
          withToken: Boolean(values["with-token"]),
        });
      case "logout":
        if (rest.length > 0) throw usageError("logout takes no arguments.");
        return await logout(io, out);
      case "ls":
        if (rest.length > 0) throw usageError("ls takes no arguments.");
        return await ls(io, out, global);
      case "rm":
        if (rest.length > 1) throw usageError("rm takes one site name.");
        return await rm(io, out, global, rest[0], { yes: Boolean(values.yes) });
      case "init":
        if (rest.length > 1)
          throw usageError("init takes at most one site name.");
        return await init(io, out, global, rest[0], {
          force: Boolean(values.force),
        });
      case "deploy":
        if (rest.length > 1)
          throw usageError("deploy takes at most one folder.");
        return await deploy(io, out, global, rest[0], { site: values.site });
    }
  } catch (error) {
    return report(io, out, error);
  }
}

function report(io: CliIo, out: Output, error: unknown): number {
  let cliError: CliError;
  if (error instanceof CliError) cliError = error;
  else if ((error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
    cliError = usageError((error as Error).message);
  } else {
    cliError = new CliError(
      "io_error",
      (error as Error)?.message ?? String(error),
      EXIT.failure,
    );
  }
  if (out.json) {
    io.stdout(
      `${JSON.stringify({ error: { code: cliError.code, message: cliError.message, ...(cliError.details ? { details: cliError.details } : {}) } })}\n`,
    );
  }
  io.stderr(`Error: ${cliError.message}\n`);
  if (cliError.showUsage) io.stderr(`\n${USAGE}`);
  return cliError.exit;
}
