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
  </head>
  <body>
    <h1>${name}</h1>
    <p>Deployed with dropsite. Edit this file, then run <code>dropsite deploy</code>.</p>
  </body>
</html>
`;
}

/** `dropsite init [name] [--force]` (spec/milestone-1/cli.md). */
export async function init(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  nameArg: string | undefined,
  options: { force: boolean; visibility?: Visibility },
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
  try {
    await fs.writeFile(
      projectPath,
      `${JSON.stringify({ ...existing?.raw, site: name }, null, 2)}\n`,
    );
    if (!existing) created.push(PROJECT_FILE);
    const index = path.join(io.cwd, "index.html");
    try {
      await fs.writeFile(index, indexHtml(name), { flag: "wx" });
      created.push("index.html");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } catch (error) {
    throw new CliError(
      "io_error",
      `Could not write files: ${(error as Error).message}`,
      EXIT.failure,
    );
  }

  out.result(site.url, { site, created });
  reportVisibility(out, site, options.visibility);
  out.info("Next: run `dropsite deploy` to publish this folder.");
  return EXIT.ok;
}
