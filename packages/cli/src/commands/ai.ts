import { authenticatedClient, type GlobalOptions } from "../context.js";
import { EXIT, usageError } from "../errors.js";
import type { CliIo } from "../io.js";
import type { Output } from "../output.js";
import { siteFromOptions } from "./access.js";
import type { SiteJson } from "./sites.js";

interface UsageJson {
  enabled: boolean;
  used: number;
  limit: number;
  resetsAt: string;
  siteUsed?: number;
}

/** `dropsite ai enable|disable|usage [--site NAME]` (spec/milestone-4/ai.md). */
export async function ai(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  args: string[],
  options: { site?: string },
): Promise<number> {
  const [action, ...extra] = args;
  if (
    extra.length > 0 ||
    (action !== "enable" && action !== "disable" && action !== "usage")
  ) {
    throw usageError("Use `dropsite ai enable`, `disable` or `usage`.");
  }
  const name = await siteFromOptions(io, options.site);
  const client = await authenticatedClient(io, global);
  const path = `/sites/${encodeURIComponent(name)}`;

  if (action === "usage") {
    const usage = await client.json<UsageJson>(`${path}/ai/usage`);
    const all =
      usage.siteUsed === undefined ? "" : ` (all users: ${usage.siteUsed})`;
    out.result(
      `You used ${usage.used} of ${usage.limit} AI tokens today on ${name}${all}. The count starts again at ${usage.resetsAt}.`,
      { site: name, usage },
    );
    if (!usage.enabled)
      out.info(`AI is off for ${name}, or this instance has no AI provider.`);
    return EXIT.ok;
  }

  const site = await client.json<SiteJson>(path, {
    method: "PATCH",
    body: { ai: action === "enable" },
  });
  out.result(`AI is ${action === "enable" ? "on" : "off"} for ${name}.`, {
    site,
  });
  if (action === "enable") {
    const usage = await client.json<UsageJson>(`${path}/ai/usage`);
    if (!usage.enabled)
      out.warn(
        "This instance has no AI provider configured yet, so calls will fail until it does.",
      );
  }
  return EXIT.ok;
}
