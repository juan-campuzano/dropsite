import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Config } from "../config.js";
import type { Auth, CreateUserResult, SignInMethods, User } from "../ports.js";
import { newId } from "../tokens.js";

interface StoredUser extends User {
  createdAt: string;
  passwordHash: string | null;
}

export interface MemoryAuth extends Auth {
  /** Session tokens by user id, for assertions. */
  sessionsOf(userId: string): string[];
}

const clone = <T>(value: T): T => structuredClone(value);

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  const actual = scryptSync(password, Buffer.from(salt!, "hex"), 32);
  return timingSafeEqual(actual, Buffer.from(hash!, "hex"));
}

function publicUser(user: StoredUser): User {
  const { createdAt: _c, passwordHash: _p, ...rest } = user;
  return clone(rest);
}

function json(status: number, body: unknown, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/**
 * In-memory `Auth` for unit tests. Mimics the parts of Better Auth that the
 * server core relies on: `POST /auth/sign-in/email`, `/auth/sign-up/email`
 * and `/auth/sign-out` with the same status codes, and a session cookie
 * named as in spec/milestone-2/accounts.md.
 */
export function createMemoryAuth(
  config: Pick<Config, "apiOrigin" | "signup" | "oauth" | "mail">,
): MemoryAuth {
  const users = new Map<string, StoredUser>();
  const sessions = new Map<string, string>();
  const secure = config.apiOrigin.startsWith("https:");
  const cookieName = secure ? "__Host-ds_session" : "ds_session";
  const cookieAttributes = `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

  const byEmail = (email: string) => {
    const wanted = email.trim().toLowerCase();
    for (const user of users.values()) if (user.email === wanted) return user;
    return undefined;
  };

  const sessionCookie = (token: string) =>
    `${cookieName}=${token}; Max-Age=${30 * 24 * 3600}; ${cookieAttributes}`;
  const clearCookie = `${cookieName}=; Max-Age=0; ${cookieAttributes}`;

  const readSession = (request: Request): string | null => {
    const header = request.headers.get("cookie") ?? "";
    for (const part of header.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === cookieName) return rest.join("=") || null;
    }
    return null;
  };

  const startSession = (user: StoredUser) => {
    const token = randomBytes(24).toString("base64url");
    sessions.set(token, user.id);
    return json(
      200,
      { token, user: publicUser(user) },
      { "set-cookie": sessionCookie(token) },
    );
  };

  const auth: MemoryAuth = {
    async ping() {},

    async handle(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/auth/")) return null;
      const body = (await request
        .clone()
        .json()
        .catch(() => ({}))) as Record<string, unknown>;
      const email = typeof body.email === "string" ? body.email : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (request.method === "POST" && url.pathname === "/auth/sign-in/email") {
        const user = byEmail(email);
        if (!user?.passwordHash || !verifyPassword(password, user.passwordHash))
          return json(401, {
            code: "INVALID_EMAIL_OR_PASSWORD",
            message: "Invalid email or password",
          });
        return startSession(user);
      }
      if (request.method === "POST" && url.pathname === "/auth/sign-up/email") {
        if (config.signup === "closed")
          return json(400, {
            code: "EMAIL_PASSWORD_SIGN_UP_DISABLED",
            message: "Sign-up is disabled",
          });
        if (password.length < 10 || password.length > 128)
          return json(400, {
            code: "PASSWORD_TOO_SHORT",
            message: "Password must be 10 to 128 characters",
          });
        if (byEmail(email))
          return json(422, {
            code: "USER_ALREADY_EXISTS",
            message: "User already exists",
          });
        const name = typeof body.name === "string" ? body.name : "";
        const created = await auth.createUser({
          email,
          name,
          password,
          emailVerified: false,
          canPublish: false,
          createdAt: new Date().toISOString(),
        });
        if (created.kind !== "created") return json(422, {});
        return startSession(users.get(created.user.id)!);
      }
      if (request.method === "POST" && url.pathname === "/auth/sign-out") {
        const token = readSession(request);
        if (token) sessions.delete(token);
        return json(200, { success: true }, { "set-cookie": clearCookie });
      }
      return json(404, { message: "Not found" });
    },

    async getSessionUser(request) {
      const token = readSession(request);
      const userId = token ? sessions.get(token) : undefined;
      const user = userId ? users.get(userId) : undefined;
      return user ? publicUser(user) : null;
    },

    async signOut(request) {
      const token = readSession(request);
      if (token) sessions.delete(token);
      return new Headers({ "set-cookie": clearCookie });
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
      const user = users.get(id);
      return user ? publicUser(user) : null;
    },

    async findUserByEmail(email) {
      const user = byEmail(email);
      return user ? publicUser(user) : null;
    },

    async listUsers() {
      return [...users.values()]
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        )
        .map(publicUser);
    },

    async createUser(input): Promise<CreateUserResult> {
      const email = input.email.trim().toLowerCase();
      if (byEmail(email)) return { kind: "email_taken" };
      const user: StoredUser = {
        id: input.id ?? newId("usr"),
        name: input.name,
        email,
        image: null,
        emailVerified: input.emailVerified,
        canPublish: input.canPublish,
        createdAt: input.createdAt,
        passwordHash: input.password ? hashPassword(input.password) : null,
      };
      users.set(user.id, user);
      return { kind: "created", user: publicUser(user) };
    },

    async updateUser(id, changes) {
      const user = users.get(id);
      if (!user) return false;
      if (changes.password !== undefined) {
        user.passwordHash = hashPassword(changes.password);
        for (const [token, owner] of sessions)
          if (owner === id) sessions.delete(token);
      }
      if (changes.emailVerified !== undefined)
        user.emailVerified = changes.emailVerified;
      if (changes.canPublish !== undefined)
        user.canPublish = changes.canPublish;
      if (changes.name !== undefined) user.name = changes.name;
      return true;
    },

    sessionsOf(userId) {
      return [...sessions].filter(([, u]) => u === userId).map(([t]) => t);
    },
  };
  return auth;
}
