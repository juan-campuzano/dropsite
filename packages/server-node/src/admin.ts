import { parseArgs } from "node:util";
import {
  generateAccessToken,
  hashToken,
  newId,
  type Auth,
  type Registry,
} from "@dropsite/server";

export interface AdminIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Reads the first line of stdin, for passwords. Never from arguments. */
  readLine?: () => Promise<string>;
  now?: () => Date;
}

export interface AdminDeps {
  registry: Registry;
  auth: Auth;
}

export const ADMIN_USAGE = `Usage: dropsite-server <command>

Commands:
  serve                                   Start the API server (default)
  users create --email <email> --name <name> [--password-stdin]
  users list
  users set-password --email <email>       (password on stdin)
  users verify-email --email <email>
  users allow-publish --email <email>
  users deny-publish --email <email>
  tokens create --email <email> [--label <label>]
  tokens list --email <email>
  tokens revoke <token-id>
`;

class UsageError extends Error {}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function pad(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) =>
    Math.max(...rows.map((r) => r[i]!.length)),
  );
  return (
    rows
      .map((r) =>
        r
          .map((cell, i) => cell.padEnd(widths[i]!))
          .join("  ")
          .trimEnd(),
      )
      .join("\n") + "\n"
  );
}

/**
 * Runs an admin command (spec/milestone-1/docker.md and
 * spec/milestone-2/accounts.md, "Admin commands").
 * Returns the exit code: 0 success, 1 failure, 2 usage error. Never prints a
 * token except the new one from `tokens create`, once, on stdout.
 */
export async function runAdmin(
  argv: string[],
  { registry, auth }: AdminDeps,
  io: AdminIo,
): Promise<number> {
  const now = io.now ?? (() => new Date());
  const [group, action, ...rest] = argv;
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        email: { type: "string" },
        name: { type: "string" },
        label: { type: "string" },
        "password-stdin": { type: "boolean" },
      },
    });
    const need = (key: "email" | "name") => {
      const value = values[key]?.trim();
      if (!value) throw new UsageError(`--${key} is required.`);
      return value;
    };
    const findUser = async () => {
      const email = need("email");
      const user = await auth.findUserByEmail(email);
      if (!user) io.stderr(`No user has the email ${email}.\n`);
      return user;
    };

    const readPassword = async (): Promise<string | null> => {
      const password = ((await io.readLine?.()) ?? "").replace(/\r?\n$/, "");
      if (password.length < 10 || password.length > 128) {
        io.stderr("The password on stdin must be 10 to 128 characters.\n");
        return null;
      }
      return password;
    };

    if (group === "users" && action === "create" && positionals.length === 0) {
      const email = need("email");
      if (!EMAIL_PATTERN.test(email))
        throw new UsageError(`"${email}" is not an email address.`);
      const name = need("name");
      let password: string | undefined;
      if (values["password-stdin"]) {
        const read = await readPassword();
        if (read === null) return 1;
        password = read;
      }
      // Users the operator creates are verified publishers.
      const result = await auth.createUser({
        id: newId("usr"),
        email,
        name,
        password,
        emailVerified: true,
        canPublish: true,
        createdAt: now().toISOString(),
      });
      if (result.kind === "email_taken") {
        io.stderr(`A user with the email ${email} already exists.\n`);
        return 1;
      }
      io.stdout(`${result.user.id}\n`);
      return 0;
    }

    if (group === "users" && action === "list" && positionals.length === 0) {
      const users = await auth.listUsers();
      io.stdout(
        pad([
          ["ID", "EMAIL", "NAME", "VERIFIED", "PUBLISHER"],
          ...users.map((u) => [
            u.id,
            u.email,
            u.name,
            u.emailVerified ? "yes" : "no",
            u.canPublish ? "yes" : "no",
          ]),
        ]),
      );
      return 0;
    }

    if (
      group === "users" &&
      [
        "set-password",
        "verify-email",
        "allow-publish",
        "deny-publish",
      ].includes(action ?? "") &&
      positionals.length === 0
    ) {
      const user = await findUser();
      if (!user) return 1;
      if (action === "set-password") {
        const password = await readPassword();
        if (password === null) return 1;
        await auth.updateUser(user.id, { password });
        io.stdout(
          `Set the password of ${user.email} and ended their sessions.\n`,
        );
      } else if (action === "verify-email") {
        await auth.updateUser(user.id, { emailVerified: true });
        io.stdout(`Marked ${user.email} as verified.\n`);
      } else {
        const allow = action === "allow-publish";
        await auth.updateUser(user.id, { canPublish: allow });
        io.stdout(
          `${user.email} ${allow ? "may now" : "may no longer"} claim sites.\n`,
        );
      }
      return 0;
    }

    if (group === "tokens" && action === "create" && positionals.length === 0) {
      const user = await findUser();
      if (!user) return 1;
      const token = generateAccessToken();
      const id = newId("tok");
      await registry.createAccessToken({
        id,
        userId: user.id,
        tokenHash: hashToken(token),
        label: values.label?.trim() || null,
        createdAt: now().toISOString(),
      });
      io.stderr(
        `Created token ${id} for ${user.email}. It is shown once and cannot be shown again.\n`,
      );
      io.stdout(`${token}\n`);
      return 0;
    }

    if (group === "tokens" && action === "list" && positionals.length === 0) {
      const user = await findUser();
      if (!user) return 1;
      const tokens = await registry.listAccessTokens(user.id);
      io.stdout(
        pad([
          ["ID", "KIND", "LABEL", "CREATED", "LAST USED", "REVOKED"],
          ...tokens.map((t) => [
            t.id,
            t.kind,
            t.label ?? "-",
            t.createdAt,
            t.lastUsedAt ?? "-",
            t.revokedAt ?? "-",
          ]),
        ]),
      );
      return 0;
    }

    if (group === "tokens" && action === "revoke" && positionals.length === 1) {
      const id = positionals[0]!;
      if (!(await registry.revokeAccessToken(id, { now: now() }))) {
        io.stderr(`No token has the id ${id}.\n`);
        return 1;
      }
      io.stdout(`Revoked ${id}.\n`);
      return 0;
    }

    throw new UsageError(
      argv.length === 0
        ? "No command given."
        : `Unknown command: ${argv.join(" ")}`,
    );
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      io.stderr(`${(error as Error).message}\n\n${ADMIN_USAGE}`);
      return 2;
    }
    throw error;
  }
}
