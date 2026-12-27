import { betterAuth, type BetterAuthOptions } from "better-auth";
import { Kysely, PostgresDialect } from "kysely";
import type pg from "pg";
import {
  deriveKey,
  newId,
  type Auth,
  type Config,
  type CreateUserResult,
  type SignInMethods,
  type User,
} from "@dropsite/server";
import type { Mailer } from "./mailer.js";

export interface BetterAuthAdapterOptions {
  /** Pool on the dropsite database. The adapter does not close it. */
  pool: pg.Pool;
  config: Pick<
    Config,
    "apiOrigin" | "authSecret" | "signup" | "oauth" | "mail"
  >;
  /** Sends verification and reset links. Required when `config.mail` is set. */
  mailer?: Mailer;
}

export type BetterAuthAdapter = Auth;

const DAY = 24 * 60 * 60;

interface StoredUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  canPublish?: boolean | null;
}

function toUser(user: StoredUser): User {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    emailVerified: Boolean(user.emailVerified),
    canPublish: Boolean(user.canPublish),
  };
}

/**
 * `Auth` on Better Auth, self-hosted on the dropsite Postgres database
 * (spec/milestone-2/accounts.md). The tables are created by the db-postgres
 * migrations: `users` (shared with the registry), `auth_sessions`,
 * `auth_accounts` and `auth_verifications`.
 */
export function createBetterAuthAdapter(
  options: BetterAuthAdapterOptions,
): BetterAuthAdapter {
  const { config, pool, mailer } = options;
  if (config.mail && !mailer)
    throw new Error("auth-better-auth: email delivery needs a mailer");
  const secure = config.apiOrigin.startsWith("https:");
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });

  const socialProviders: NonNullable<BetterAuthOptions["socialProviders"]> = {};
  if (config.oauth.github) {
    socialProviders.github = {
      clientId: config.oauth.github.clientId,
      clientSecret: config.oauth.github.clientSecret,
      disableImplicitSignUp: config.signup === "closed",
    };
  }
  if (config.oauth.google) {
    socialProviders.google = {
      clientId: config.oauth.google.clientId,
      clientSecret: config.oauth.google.clientSecret,
      disableImplicitSignUp: config.signup === "closed",
    };
  }

  const auth = betterAuth({
    appName: "dropsite",
    baseURL: config.apiOrigin,
    basePath: "/auth",
    secret: deriveKey(
      config.authSecret,
      "dropsite platform session v1",
    ).toString("hex"),
    trustedOrigins: [config.apiOrigin],
    telemetry: { enabled: false },
    // dropsite applies its own limits (spec/milestone-2/limits-and-errors.md).
    rateLimit: { enabled: false },
    database: { db, type: "postgres" },
    emailAndPassword: {
      enabled: true,
      disableSignUp: config.signup === "closed",
      minPasswordLength: 10,
      maxPasswordLength: 128,
      autoSignIn: true,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 60 * 60,
      sendResetPassword: mailer
        ? async ({ user, url }) => {
            await mailer.send({
              to: user.email,
              subject: "Reset your dropsite password",
              text: `Someone asked to reset the password of your dropsite account.\n\nTo choose a new password, open this link within 1 hour:\n${url}\n\nIf it wasn't you, ignore this email.\n`,
            });
          }
        : undefined,
    },
    emailVerification: mailer
      ? {
          sendOnSignUp: true,
          expiresIn: DAY,
          autoSignInAfterVerification: false,
          sendVerificationEmail: async ({ user, url }) => {
            await mailer.send({
              to: user.email,
              subject: "Verify your email for dropsite",
              text: `To verify your email address, open this link within 24 hours:\n${url}\n\nIf you didn't create a dropsite account, ignore this email.\n`,
            });
          },
        }
      : undefined,
    socialProviders,
    account: {
      modelName: "auth_accounts",
      fields: {
        accountId: "account_id",
        providerId: "provider_id",
        userId: "user_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      // Links an OAuth sign-in to an existing user only when the provider
      // reports the email as verified (and the local email is verified).
      accountLinking: { enabled: true, trustedProviders: [] },
    },
    user: {
      modelName: "users",
      fields: {
        emailVerified: "email_verified",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      additionalFields: {
        canPublish: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
          fieldName: "can_publish",
        },
      },
    },
    session: {
      modelName: "auth_sessions",
      expiresIn: 30 * DAY,
      updateAge: DAY,
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        userId: "user_id",
      },
    },
    verification: {
      modelName: "auth_verifications",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    advanced: {
      // Better Auth would add a `__Secure-` prefix to every name; the session
      // cookie is `__Host-` over HTTPS instead, set with its own attributes.
      useSecureCookies: false,
      defaultCookieAttributes: { secure },
      cookiePrefix: "ds",
      cookies: {
        session_token: {
          name: secure ? "__Host-ds_session" : "ds_session",
          attributes: { path: "/", sameSite: "lax", httpOnly: true, secure },
        },
      },
      ipAddress: { ipAddressHeaders: ["x-forwarded-for"] },
      database: {
        generateId: ({ model }) =>
          model === "user" || model === "users"
            ? newId("usr")
            : newId(model.slice(0, 4).replace(/[^a-z]/g, "") || "id", 16),
      },
    },
  });

  const context = () => auth.$context;

  const adapter: BetterAuthAdapter = {
    async ping() {
      await pool.query("SELECT 1 FROM auth_sessions LIMIT 1");
    },

    async handle(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/auth/")) return null;
      return auth.handler(request);
    },

    async getSessionUser(request) {
      const session = await auth.api
        .getSession({ headers: request.headers })
        .catch(async () => {
          // A database that is down must not look like a signed-out visitor.
          await pool.query("SELECT 1");
          return null;
        });
      return session?.user ? toUser(session.user as StoredUser) : null;
    },

    async signOut(request) {
      const headers = new Headers({
        origin: config.apiOrigin,
        "content-type": "application/json",
      });
      const cookie = request.headers.get("cookie");
      if (cookie) headers.set("cookie", cookie);
      const response = await auth.handler(
        new Request(`${config.apiOrigin}/auth/sign-out`, {
          method: "POST",
          headers,
          body: "{}",
        }),
      );
      const out = new Headers();
      for (const value of response.headers.getSetCookie())
        out.append("set-cookie", value);
      return out;
    },

    methods(): SignInMethods {
      return {
        password: true,
        signUp: config.signup === "open",
        providers: [
          ...(config.oauth.github ? (["github"] as const) : []),
          ...(config.oauth.google ? (["google"] as const) : []),
        ],
        emailDelivery: config.mail !== null,
      };
    },

    async getUser(id) {
      const user = await (await context()).internalAdapter.findUserById(id);
      return user ? toUser(user as StoredUser) : null;
    },

    async findUserByEmail(email) {
      const found = await (
        await context()
      ).internalAdapter.findUserByEmail(email.trim().toLowerCase());
      return found?.user ? toUser(found.user as StoredUser) : null;
    },

    async listUsers() {
      const users = await (
        await context()
      ).internalAdapter.listUsers(undefined, undefined, {
        field: "createdAt",
        direction: "asc",
      });
      return users.map((u) => toUser(u as StoredUser));
    },

    async createUser(input): Promise<CreateUserResult> {
      const ctx = await context();
      const email = input.email.trim().toLowerCase();
      if (await ctx.internalAdapter.findUserByEmail(email))
        return { kind: "email_taken" };
      const user = await ctx.internalAdapter.createUser(
        {
          ...(input.id ? { id: input.id } : {}),
          name: input.name,
          email,
          emailVerified: input.emailVerified,
          canPublish: input.canPublish,
          createdAt: new Date(input.createdAt),
          updatedAt: new Date(input.createdAt),
        },
        { method: "admin" },
      );
      if (input.password !== undefined) {
        await ctx.internalAdapter.createAccount({
          providerId: "credential",
          accountId: user.id,
          userId: user.id,
          password: await ctx.password.hash(input.password),
        });
      }
      return { kind: "created", user: toUser(user as StoredUser) };
    },

    async updateUser(id, changes) {
      const ctx = await context();
      const user = await ctx.internalAdapter.findUserById(id);
      if (!user) return false;
      if (changes.password !== undefined) {
        const hash = await ctx.password.hash(changes.password);
        if (await ctx.internalAdapter.findCredentialAccount(id)) {
          await ctx.internalAdapter.updatePassword(id, hash);
        } else {
          await ctx.internalAdapter.createAccount({
            providerId: "credential",
            accountId: id,
            userId: id,
            password: hash,
          });
        }
        await ctx.internalAdapter.deleteUserSessions(id);
      }
      const fields: Record<string, unknown> = {};
      if (changes.emailVerified !== undefined)
        fields.emailVerified = changes.emailVerified;
      if (changes.canPublish !== undefined)
        fields.canPublish = changes.canPublish;
      if (changes.name !== undefined) fields.name = changes.name;
      if (Object.keys(fields).length > 0)
        await ctx.internalAdapter.updateUser(id, fields);
      return true;
    },
  };
  return adapter;
}
