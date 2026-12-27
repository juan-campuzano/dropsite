import * as fs from "node:fs/promises";
import * as path from "node:path";
import { authenticatedClient, type GlobalOptions } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { CliIo } from "../io.js";
import type { Output } from "../output.js";
import { PROJECT_FILE, readProjectFile } from "../project.js";
import { reportVisibility, type Visibility } from "./access.js";
import { checkSiteName, type SiteJson } from "./sites.js";

/** The folder name lowercased, with anything not allowed in a name replaced by hyphens. */
export function suggestName(folder: string): string {
  return path
    .basename(folder)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

function indexHtml(name: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${name}</title>
    <script src="/_ds/sdk.js"></script>
  </head>
  <body>
    <h1>${name}</h1>
    <p>Deployed with dropsite. Edit this file, then run <code>dropsite deploy</code>.</p>
    <p id="user"></p>
    <script type="module">
      const user = await dropsite.auth.user();
      document.getElementById("user").textContent = user
        ? \`Signed in as \${user.name}.\`
        : "Not signed in.";
    </script>
  </body>
</html>
`;
}

/** Files for coding agents (spec/milestone-2/cli.md#dropsite-init-for-coding-agents), bundled with the CLI. */
export const AGENT_FILES = [
  "AGENTS.md",
  ".claude/skills/dropsite-deploy/SKILL.md",
  ".claude/skills/dropsite-db/SKILL.md",
  ".claude/skills/dropsite-files/SKILL.md",
  ".claude/skills/dropsite-auth/SKILL.md",
  ".claude/skills/dropsite-ai/SKILL.md",
  ".claude/skills/dropsite-realtime/SKILL.md",
] as const;

const templatePath = (file: string) =>
  new URL(
    `../../templates/${file.replace(/^\.claude\//, "")}`,
    import.meta.url,
  );

async function agentFile(
  file: string,
  site: { name: string; url: string },
): Promise<string> {
  const text = await fs.readFile(templatePath(file), "utf8");
  return text.replaceAll("{{site}}", site.name).replaceAll("{{url}}", site.url);
}

/** Writes `content` unless the file exists; returns whether it was written. */
async function writeNew(file: string, content: string): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(file, content, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * `dropsite init [name] [--force] [--no-agents]` (spec/milestone-1/cli.md,
 * spec/milestone-2/cli.md#dropsite-init-for-coding-agents).
 */
export async function init(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  nameArg: string | undefined,
  options: { force: boolean; visibility?: Visibility; agents: boolean },
): Promise<number> {
  let name = nameArg;
  if (name === undefined) {
    if (!io.stdinIsTTY) {
      throw new CliError(
        "usage",
        "init needs a site name: `dropsite init <name>`.",
        EXIT.usage,
        { showUsage: true },
      );
    }
    const suggestion = suggestName(io.cwd);
    const answer = (
      await io.prompt(`Site name${suggestion ? ` (${suggestion})` : ""}: `)
    ).trim();
    name = answer || suggestion;
  }
  checkSiteName(name);

  const projectPath = path.join(io.cwd, PROJECT_FILE);
  const existing = await readProjectFile(projectPath);
  if (
    existing?.site !== undefined &&
    existing.site !== name &&
    !options.force
  ) {
    throw new CliError(
      "usage",
      `${PROJECT_FILE} already deploys to "${existing.site}". Pass --force to switch it to "${name}".`,
      EXIT.usage,
    );
  }

  const client = await authenticatedClient(io, global);
  const site = await client.json<SiteJson>("/sites", {
    method: "POST",
    body:
      options.visibility === undefined
        ? { name }
        : { name, visibility: options.visibility },
  });

  const created: string[] = [];
  const kept: string[] = [];
  try {
    await fs.writeFile(
      projectPath,
      `${JSON.stringify({ ...existing?.raw, site: name }, null, 2)}\n`,
    );
    if (!existing) created.push(PROJECT_FILE);
    if (await writeNew(path.join(io.cwd, "index.html"), indexHtml(name)))
      created.push("index.html");
    if (options.agents) {
      for (const file of AGENT_FILES) {
        const written = await writeNew(
          path.join(io.cwd, file),
          await agentFile(file, site),
        );
        (written ? created : kept).push(file);
      }
    }
  } catch (error) {
    throw new CliError(
      "io_error",
      `Could not write files: ${(error as Error).message}`,
      EXIT.failure,
    );
  }

  for (const file of kept)
    out.info(
      `Kept ${file}: it already exists. Delete it and run init again to refresh it.`,
    );
  out.result(site.url, { site, created });
  reportVisibility(out, site, options.visibility);
  out.info("Next: run `dropsite deploy` to publish this folder.");
  return EXIT.ok;
}
