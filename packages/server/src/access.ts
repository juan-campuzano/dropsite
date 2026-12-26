import type { Registry, SiteRecord, User } from "./ports.js";

/**
 * The answer to "may this user use this site?"
 * (spec/milestone-2/visibility-and-access.md#access-check):
 *
 * - `allowed`: the owner, or a member who has consented.
 * - `needs_consent`: a member who has not consented yet. Only the sign-in
 *   flow acts on it (it asks); everywhere else it means no.
 * - `denied`: not a member.
 */
export type SiteAccess = "allowed" | "needs_consent" | "denied";

/** Trimmed and lowercased, as invites are stored and compared. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Whether a normalized email is acceptable for an invite: one `@`, a
 * non-empty local part, a domain with at least one dot that does not start
 * or end it, and at most 254 characters.
 */
export function isValidInviteEmail(email: string): boolean {
  if (email.length === 0 || email.length > 254) return false;
  if (/\s/.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (local.length === 0) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((label) => label.length > 0);
}

/**
 * Applies the shared access check. `site` is the current incarnation, or
 * null when the name has none (then the answer is `denied`).
 */
export async function siteAccess(
  registry: Pick<Registry, "hasConsent" | "isInvited">,
  site: SiteRecord | null,
  user: Pick<User, "id" | "email" | "emailVerified">,
): Promise<SiteAccess> {
  if (!site) return "denied";
  if (site.ownerId === user.id) return "allowed";
  let member = site.visibility === "public" || site.visibility === "signed-in";
  if (!member && user.emailVerified) {
    member = await registry.isInvited(site.id, normalizeEmail(user.email));
  }
  if (!member) return "denied";
  return (await registry.hasConsent(user.id, site.id))
    ? "allowed"
    : "needs_consent";
}
