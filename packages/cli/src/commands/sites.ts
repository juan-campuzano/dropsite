import { authenticatedClient, type GlobalOptions } from "../context.js";
import { CliError, EXIT, usageError } from "../errors.js";
import type { CliIo } from "../io.js";
import { table, type Output } from "../output.js";

export interface SiteJson {
  name: string;
  url: string;
  visibility: string;
  ai?: boolean;
  ownerId: string;
  createdAt: string;
  liveDeployId: string | null;
  lastDeployedAt: string | null;
}

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NAME_RULES =
  "Site names are 3 to 63 characters: lowercase letters, digits and single hyphens, not at the start or end.";

export function isValidSiteName(name: string): boolean {
  return name.length >= 3 && name.length <= 63 && NAME_PATTERN.test(name);
}

export function checkSiteName(name: string): void {
  if (isValidSiteName(name)) return;
  const lower = name.toLowerCase();
  const hint =
    lower !== name && isValidSiteName(lower) ? ` Did you mean "${lower}"?` : "";
  throw new CliError(
    "usage",
    `"${name}" is not a valid site name. ${NAME_RULES}${hint}`,
    EXIT.usage,
  );
}

/** `dropsite ls` */
export async function ls(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
): Promise<number> {
  const client = await authenticatedClient(io, global);
  const { sites } = await client.json<{ sites: SiteJson[] }>("/sites");
  const sorted = [...sites].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  if (sorted.length === 0 && !out.json) {
    out.info("No sites yet.");
    return EXIT.ok;
  }
  out.result(
    table([
      ["NAME", "VISIBILITY", "URL", "DEPLOYED"],
      ...sorted.map((s) => [
        s.name,
        s.visibility,
        s.url,
        s.lastDeployedAt ?? "never",
      ]),
    ]),
    { sites: sorted },
  );
  return EXIT.ok;
}

/** `dropsite rm <name> [--yes]` */
export async function rm(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  name: string | undefined,
  options: { yes: boolean },
): Promise<number> {
  if (!name) throw usageError("rm needs the name of the site to delete.");
  checkSiteName(name);
  const client = await authenticatedClient(io, global);
  if (!options.yes) {
    if (!io.stdinIsTTY) {
      throw new CliError(
        "usage",
        `Deleting needs confirmation. Run \`dropsite rm ${name} --yes\`.`,
        EXIT.usage,
      );
    }
    const typed = await io.prompt(
      `This deletes ${name} and its files. Type the site name to confirm: `,
    );
    if (typed.trim() !== name) {
      throw new CliError(
        "cancelled",
        "Not deleted: the name did not match.",
        EXIT.failure,
      );
    }
  }
  await client.json(`/sites/${encodeURIComponent(name)}`, { method: "DELETE" });
  out.info(`Deleted ${name}.`);
  out.result(null, { deleted: name });
  return EXIT.ok;
}
