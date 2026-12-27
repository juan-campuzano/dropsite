import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ai } from "./commands/ai.js";
import { deploy } from "./commands/deploy.js";
import { init } from "./commands/init.js";
import {
  checkVisibility,
  invite,
  invites,
  uninvite,
  visibility,
  type Visibility,
} from "./commands/access.js";
import { login, logout, whoami } from "./commands/login.js";
import { ls, rm } from "./commands/sites.js";
import { token } from "./commands/tokens.js";
import type { GlobalOptions } from "./context.js";
import { CliError, EXIT, usageError } from "./errors.js";
import type { CliIo } from "./io.js";
import { Output } from "./output.js";

export const USAGE = `Usage: dropsite <command> [options]

Commands:
  login [--with-token] [--no-browser]
                              Log in (in a browser, or with a token on stdin)
  logout                      Revoke and forget the stored token
  whoami                      Show who is logged in
  init [name] [--force] [--no-agents]
                              Claim a site name and prepare this folder
                              (with AGENTS.md and skills for coding agents)
  deploy [folder] [--site N]  Deploy a folder and print its URL
  ls                          List your sites
  rm <name> [--yes]           Delete a site
  visibility [private|signed-in|public] [--site N]
                              Show or set who can open a site
  invite <email>... [--site N]    Let people open a private site
  uninvite <email>... [--site N]  Remove invites
  invites [--site N]          List a site's invites
  ai enable|disable|usage [--site N]
                              Turn a site's AI on or off; tokens used today
  token create --label L | list | revoke <id>
                              Manage personal access tokens

Claim options for init and deploy (new sites only; new sites are private):
  --visibility private|signed-in|public
  --public        Same as --visibility public

Options:
  --api-url URL   API base URL ending in /v1 (or DROPSITE_API_URL)
  --json          Print one JSON object on stdout
  -h, --help      Show help
  --version       Show the version

Environment: DROPSITE_API_URL, DROPSITE_TOKEN, DROPSITE_CREDENTIAL_STORE
(auto, keychain or file), NO_COLOR.
`;

const COMMAND_OPTIONS = {
  login: ["with-token", "no-browser"],
  logout: [],
  whoami: [],
  init: ["force", "visibility", "public", "no-agents"],
  deploy: ["site", "visibility", "public"],
  ls: [],
  rm: ["yes"],
  visibility: ["site"],
  invite: ["site"],
  uninvite: ["site"],
  invites: ["site"],
  ai: ["site"],
  token: ["label"],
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
        "no-browser": { type: "boolean" },
        "no-agents": { type: "boolean" },
        visibility: { type: "string" },
        public: { type: "boolean" },
        label: { type: "string" },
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
          noBrowser: Boolean(values["no-browser"]),
        });
      case "logout":
        if (rest.length > 0) throw usageError("logout takes no arguments.");
        return await logout(io, out, global);
      case "whoami":
        if (rest.length > 0) throw usageError("whoami takes no arguments.");
        return await whoami(io, out, global);
      case "visibility":
        if (rest.length > 1)
          throw usageError("visibility takes at most one value.");
        return await visibility(io, out, global, rest[0], {
          site: values.site,
        });
      case "invite":
        return await invite(io, out, global, rest, { site: values.site });
      case "uninvite":
        return await uninvite(io, out, global, rest, { site: values.site });
      case "invites":
        if (rest.length > 0) throw usageError("invites takes no arguments.");
        return await invites(io, out, global, { site: values.site });
      case "ai":
        return await ai(io, out, global, rest, { site: values.site });
      case "token":
        return await token(io, out, global, rest, { label: values.label });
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
          visibility: claimVisibility(values),
          agents: !values["no-agents"],
        });
      case "deploy":
        if (rest.length > 1)
          throw usageError("deploy takes at most one folder.");
        return await deploy(io, out, global, rest[0], {
          site: values.site,
          visibility: claimVisibility(values),
        });
    }
  } catch (error) {
    return report(io, out, error);
  }
}

/** The visibility asked for with --visibility or --public, if any. */
function claimVisibility(values: {
  visibility?: string;
  public?: boolean;
}): Visibility | undefined {
  const fromFlag =
    values.visibility === undefined
      ? undefined
      : checkVisibility(values.visibility);
  if (values.public) {
    if (fromFlag !== undefined && fromFlag !== "public")
      throw usageError(
        `--public and --visibility ${fromFlag} disagree; pass one of them.`,
      );
    return "public";
  }
  return fromFlag;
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
