import { randomBytes, randomInt } from "node:crypto";
import type { ApiApp } from "../app.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { ApiError } from "../errors.js";
import type {
  AccountTokenRecord,
  Auth,
  Registry,
  TokenKind,
} from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import {
  generateAccessToken,
  generateAppToken,
  generateCliToken,
  hashToken,
  newId,
} from "../tokens.js";
import { userJson } from "./me.js";
import { s256 } from "../site-auth.js";
import { clientIp } from "./platform.js";

export interface TokenDependencies {
  config: Config;
  registry: Registry;
  auth: Auth;
  clock: () => Date;
  rateLimits: RateLimiter;
}

/** Characters of a user code: no vowels and no look-alikes (spec/milestone-2/tokens-and-cli-login.md). */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const DEVICE_POLL_INTERVAL_SECONDS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A new user code, 8 characters, without the hyphen. */
export function generateUserCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++)
    code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return code;
}

/** `BCDFGHJK` as shown to people: `BCDF-GHJK`. */
export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * A typed user code in its stored form, ignoring case, spaces and hyphens,
 * or null when it cannot be one.
 */
export function normalizeUserCode(raw: string): string | null {
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  if (code.length !== 8) return null;
  for (const ch of code) if (!USER_CODE_ALPHABET.includes(ch)) return null;
  return code;
}

export function tokenJson(token: AccountTokenRecord) {
  return {
    id: token.id,
    kind: token.kind,
    label: token.label,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
    expiresAt: token.expiresAt,
  };
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(
      "invalid_request",
      "The request body must be a JSON object.",
    );
  }
  return body as Record<string, unknown>;
}

function optionalName(
  value: unknown,
  field: string,
  required: boolean,
): string | null {
  if (value === undefined && !required) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > 100) {
    throw new ApiError(
      "invalid_request",
      `${field} ${required ? "is required and " : ""}must be a string of 1 to 100 characters.`,
      { details: { field } },
    );
  }
  return value;
}

function tokenLimitReached(max: number): ApiError {
  return new ApiError(
    "token_limit_reached",
    `You already hold ${max} account tokens. Revoke one before creating another.`,
    { details: { max } },
  );
}

/**
 * `/tokens` and the device flow under `/auth/device`
 * (spec/milestone-2/tokens-and-cli-login.md).
 */
export function tokenRoutes(api: ApiApp, deps: TokenDependencies): void {
  const { config, registry, auth, clock, rateLimits } = deps;
  const { limits } = config;

  async function createToken(
    userId: string,
    kind: TokenKind,
    label: string,
  ): Promise<{ token: string; record: AccountTokenRecord }> {
    const now = clock();
    const token = {
      pat: generateAccessToken,
      cli: generateCliToken,
      app: generateAppToken,
    }[kind]();
    const record: Omit<AccountTokenRecord, "lastUsedAt" | "revokedAt"> = {
      id: newId("tok"),
      userId,
      tokenHash: hashToken(token),
      label,
      kind,
      createdAt: now.toISOString(),
      expiresAt:
        kind !== "pat"
          ? new Date(
              now.getTime() + limits.cliTokenIdleDays * DAY_MS,
            ).toISOString()
          : null,
    };
    await registry.createAccountToken(record);
    return { token, record: { ...record, lastUsedAt: null, revokedAt: null } };
  }

  async function underLimit(userId: string): Promise<boolean> {
    const count = await registry.countActiveAccountTokens(userId, {
      now: clock(),
    });
    return count < limits.maxAccountTokensPerUser;
  }

  api.get("/tokens", async (c) => {
    await rateLimits.request(c);
    const now = clock().getTime();
    const tokens = (await registry.listAccountTokens(c.get("user").id)).filter(
      (t) => t.expiresAt === null || new Date(t.expiresAt).getTime() > now,
    );
    return c.json({ tokens: tokens.map(tokenJson) }, 200);
  });

  api.post("/tokens", async (c) => {
    await rateLimits.request(c);
    const user = c.get("user");
    const body = bodyObject(await readJsonBody(c, limits.maxRequestBodyBytes));
    const label = optionalName(body.label, "label", true)!;
    if (!(await underLimit(user.id)))
      throw tokenLimitReached(limits.maxAccountTokensPerUser);
    const { token, record } = await createToken(user.id, "pat", label);
    return c.json({ ...tokenJson(record), token }, 201);
  });

  api.delete("/tokens/:tokenId", async (c) => {
    await rateLimits.request(c);
    const raw = c.req.param("tokenId");
    const tokenId = raw === "current" ? c.get("token").id : raw;
    const revoked =
      tokenId !== null &&
      tokenId.length <= 64 &&
      (await registry.revokeAccountToken(c.get("user").id, tokenId, {
        now: clock(),
      }));
    if (!revoked) {
      throw new ApiError("token_not_found", "No such token.", {
        details: { tokenId: raw.slice(0, 64) },
      });
    }
    return c.body(null, 204);
  });

  // The end of a native app's sign-in (spec/milestone-4/app.md): the code
  // the browser brought back, and the PKCE verifier only that app holds.
  api.post("/auth/app/token", async (c) => {
    await rateLimits.appToken(clientIp(c));
    const body = bodyObject(await readJsonBody(c, limits.maxRequestBodyBytes));
    const invalidGrant = () =>
      new ApiError(
        "invalid_grant",
        "The code is unknown, used or expired, or the verifier is wrong.",
      );
    const { code, codeVerifier } = body;
    if (
      typeof code !== "string" ||
      typeof codeVerifier !== "string" ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)
    )
      throw invalidGrant();
    const record = await registry.consumeAppCode(hashToken(code), {
      now: clock(),
    });
    if (!record || s256(codeVerifier) !== record.codeChallenge)
      throw invalidGrant();
    const user = await auth.getUser(record.userId);
    if (!user) throw invalidGrant();
    if (!(await underLimit(user.id)))
      throw tokenLimitReached(limits.maxAccountTokensPerUser);
    const { token, record: created } = await createToken(
      user.id,
      "app",
      record.clientName,
    );
    return c.json(
      { token, tokenId: created.id, user: userJson(user, config) },
      200,
    );
  });

  api.post("/auth/device", async (c) => {
    await rateLimits.deviceStart(clientIp(c));
    const raw =
      c.req.raw.body === null
        ? {}
        : await readJsonBody(c, limits.maxRequestBodyBytes);
    const clientName = optionalName(
      bodyObject(raw).clientName,
      "clientName",
      false,
    );
    const now = clock();
    const deviceCode = `dc_${randomBytes(32).toString("base64url")}`;
    const userCode = generateUserCode();
    await registry.createDeviceCode({
      deviceCodeHash: hashToken(deviceCode),
      userCode,
      clientName,
      createdAt: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + limits.deviceCodeSeconds * 1000,
      ).toISOString(),
      intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS,
    });
    const verificationUri = `${config.apiOrigin}/device`;
    const shown = formatUserCode(userCode);
    return c.json(
      {
        deviceCode,
        userCode: shown,
        verificationUri,
        verificationUriComplete: `${verificationUri}?code=${shown}`,
        expiresIn: limits.deviceCodeSeconds,
        interval: DEVICE_POLL_INTERVAL_SECONDS,
      },
      200,
    );
  });

  api.post("/auth/device/token", async (c) => {
    const body = bodyObject(await readJsonBody(c, limits.maxRequestBodyBytes));
    if (typeof body.deviceCode !== "string" || body.deviceCode.length > 200) {
      throw new ApiError(
        "invalid_request",
        "deviceCode is required and must be a string.",
        { details: { field: "deviceCode" } },
      );
    }
    const state = await registry.pollDeviceCode(hashToken(body.deviceCode), {
      now: clock(),
    });
    switch (state.kind) {
      case "pending":
        throw new ApiError(
          "authorization_pending",
          "The code has not been approved yet.",
        );
      case "slow_down":
        throw new ApiError(
          "slow_down",
          "Polling too often. Add 5 seconds to the interval.",
        );
      case "denied":
        throw new ApiError("access_denied", "The code was denied.");
      case "expired":
        throw new ApiError(
          "expired_token",
          "The code expired. Start the login again.",
        );
      case "invalid":
        throw new ApiError(
          "invalid_device_code",
          "Unknown device code, or it was already used.",
        );
      case "approved": {
        const user = await auth.getUser(state.userId);
        if (!user) {
          throw new ApiError(
            "invalid_device_code",
            "Unknown device code, or it was already used.",
          );
        }
        if (!(await underLimit(user.id)))
          throw tokenLimitReached(limits.maxAccountTokensPerUser);
        const { token, record } = await createToken(
          user.id,
          "cli",
          state.clientName ?? "dropsite CLI",
        );
        return c.json(
          { token, tokenId: record.id, user: userJson(user, config) },
          200,
        );
      }
    }
  });
}
