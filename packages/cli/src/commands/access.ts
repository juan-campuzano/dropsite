import { ApiResponseError, type ApiClient } from "../api.js";
import { authenticatedClient, type GlobalOptions } from "../context.js";
import { CliError, EXIT, usageError } from "../errors.js";
import type { CliIo } from "../io.js";
import type { Output } from "../output.js";
import { findProjectFile } from "../project.js";
import { checkSiteName, type SiteJson } from "./sites.js";

export const VISIBILITIES = ["private", "signed-in", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export function checkVisibility(value: string): Visibility {
  if ((VISIBILITIES as readonly string[]).includes(value))
    return value as Visibility;
  throw usageError(
    `"${value}" is not a visibility. Use private, signed-in or public.`,
  );
}

/** The site from --site or the nearest dropsite.json, as for deploy. */
export async function siteFromOptions(
  io: CliIo,
  site: string | undefined,
): Promise<string> {
  const name = site ?? (await findProjectFile(io.cwd))?.site;
  if (!name) {
    throw new CliError(
      "no_site",
      "Which site? Pass --site <name>, or run this in a folder with dropsite.json.",
      EXIT.usage,
    );
  }
  checkSiteName(name);
  return name;
}

/** Same rules as the server's invite check (spec/milestone-2/visibility-and-access.md). */
export function isValidEmail(raw: string): boolean {
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || /\s/.test(email))
    return false;
  const parts = email.split("@");
  if (parts.length !== 2 || parts[0]!.length === 0) return false;
  const labels = parts[1]!.split(".");
  return labels.length >= 2 && labels.every((l) => l.length > 0);
}

const site = (client: ApiClient, name: string) =>
  client.json<SiteJson>(`/sites/${encodeURIComponent(name)}`);

/** `dropsite visibility [private|signed-in|public] [--site NAME]` */
export async function visibility(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  value: string | undefined,
  options: { site?: string },
): Promise<number> {
  const wanted = value === undefined ? undefined : checkVisibility(value);
  const name = await siteFromOptions(io, options.site);
  const client = await authenticatedClient(io, global);
  const result =
    wanted === undefined
      ? await site(client, name)
      : await client.json<SiteJson>(`/sites/${encodeURIComponent(name)}`, {
          method: "PATCH",
          body: { visibility: wanted },
        });
  out.result(result.visibility, { site: result });
  return EXIT.ok;
}

function checkEmails(emails: string[], command: string): void {
  if (emails.length === 0)
    throw usageError(`${command} needs at least one email.`);
  const bad = emails.find((e) => !isValidEmail(e));
  if (bad !== undefined)
    throw usageError(`"${bad}" is not a valid email address.`);
}

/** `dropsite invite <email>... [--site NAME]` */
export async function invite(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  emails: string[],
  options: { site?: string },
): Promise<number> {
  checkEmails(emails, "invite");
  const name = await siteFromOptions(io, options.site);
  const client = await authenticatedClient(io, global);
  const invited: unknown[] = [];
  for (const email of emails) {
    invited.push(
      await client.json(`/sites/${encodeURIComponent(name)}/invites`, {
        method: "POST",
        body: { email },
      }),
    );
    out.info(`Invited ${email.trim().toLowerCase()} to ${name}.`);
  }
  const current = await site(client, name);
  if (current.visibility !== "private") {
    out.info(
      `${name} is ${current.visibility}: invites only matter for private sites.`,
    );
  }
  out.result(null, { site: name, invited });
  return EXIT.ok;
}

/** `dropsite uninvite <email>... [--site NAME]` */
export async function uninvite(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  emails: string[],
  options: { site?: string },
): Promise<number> {
  checkEmails(emails, "uninvite");
  const name = await siteFromOptions(io, options.site);
  const client = await authenticatedClient(io, global);
  const removed: string[] = [];
  const notInvited: string[] = [];
  for (const raw of emails) {
    const email = raw.trim().toLowerCase();
    try {
      await client.json(
        `/sites/${encodeURIComponent(name)}/invites/${encodeURIComponent(email)}`,
        { method: "DELETE" },
      );
      removed.push(email);
      out.info(`Removed ${email} from ${name}.`);
    } catch (error) {
      if (
        !(error instanceof ApiResponseError) ||
        error.code !== "invite_not_found"
      )
        throw error;
      notInvited.push(email);
      out.warn(`${email} was not invited to ${name}.`);
    }
  }
  if (notInvited.length > 0) {
    throw new CliError(
      "invite_not_found",
      `Not invited: ${notInvited.join(", ")}.`,
      EXIT.failure,
      { details: { removed, notInvited } },
    );
  }
  out.result(null, { site: name, removed });
  return EXIT.ok;
}

/** `dropsite invites [--site NAME]` */
export async function invites(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  options: { site?: string },
): Promise<number> {
  const name = await siteFromOptions(io, options.site);
  const client = await authenticatedClient(io, global);
  const { invites: list } = await client.json<{
    invites: Array<{ email: string; createdAt: string }>;
  }>(`/sites/${encodeURIComponent(name)}/invites`);
  if (list.length === 0 && !out.json) {
    out.info(`No one is invited to ${name}.`);
    return EXIT.ok;
  }
  out.result(list.map((i) => i.email).join("\n"), { invites: list });
  return EXIT.ok;
}

/**
 * After `init` or `deploy` claimed or found a site: warns when the
 * visibility asked for differs from the site's, and says when it is private
 * (spec/milestone-2/cli.md#claiming-in-init-and-deploy).
 */
export function reportVisibility(
  out: Output,
  site: Pick<SiteJson, "name" | "visibility">,
  wanted: Visibility | undefined,
): void {
  if (wanted !== undefined && site.visibility !== wanted) {
    out.warn(
      `${site.name} already exists and stays ${site.visibility}; --visibility and --public only apply to new sites. Run \`dropsite visibility ${wanted}\` to change it.`,
    );
  }
  if (site.visibility === "private") {
    out.info(
      `${site.name} is private: only you and people you invite can open it.`,
    );
  }
}
