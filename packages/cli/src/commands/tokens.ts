import { authenticatedClient, type GlobalOptions } from "../context.js";
import { EXIT, usageError } from "../errors.js";
import type { CliIo } from "../io.js";
import { table, type Output } from "../output.js";

interface TokenJson {
  id: string;
  kind: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** `dropsite token create|list|revoke` (spec/milestone-2/cli.md#dropsite-token). */
export async function token(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  args: string[],
  options: { label?: string },
): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "create": {
      if (rest.length > 0) throw usageError("token create takes no arguments.");
      if (!options.label?.trim())
        throw usageError("token create needs --label LABEL.");
      const client = await authenticatedClient(io, global);
      const created = await client.json<TokenJson & { token: string }>(
        "/tokens",
        { method: "POST", body: { label: options.label } },
      );
      out.result(created.token, {
        token: created.token,
        id: created.id,
        label: created.label,
      });
      out.info(
        "This token is shown once. Store it now; it cannot be shown again.",
      );
      return EXIT.ok;
    }
    case "list": {
      if (rest.length > 0) throw usageError("token list takes no arguments.");
      if (options.label !== undefined)
        throw usageError("token list does not take --label.");
      const client = await authenticatedClient(io, global);
      const { tokens } = await client.json<{ tokens: TokenJson[] }>("/tokens");
      if (tokens.length === 0 && !out.json) {
        out.info("No tokens.");
        return EXIT.ok;
      }
      out.result(
        table([
          ["ID", "KIND", "LABEL", "CREATED", "LAST USED"],
          ...tokens.map((t) => [
            t.id,
            t.kind,
            t.label ?? "",
            t.createdAt,
            t.lastUsedAt ?? "never",
          ]),
        ]),
        { tokens },
      );
      return EXIT.ok;
    }
    case "revoke": {
      if (rest.length !== 1)
        throw usageError("token revoke takes one token id.");
      if (options.label !== undefined)
        throw usageError("token revoke does not take --label.");
      const client = await authenticatedClient(io, global);
      await client.json(`/tokens/${encodeURIComponent(rest[0]!)}`, {
        method: "DELETE",
      });
      out.info(`Revoked ${rest[0]}.`);
      out.result(null, { revoked: rest[0] });
      return EXIT.ok;
    }
    default:
      throw usageError(
        sub === undefined
          ? "token needs a subcommand: create, list or revoke."
          : `Unknown token subcommand "${sub}". Use create, list or revoke.`,
      );
  }
}
