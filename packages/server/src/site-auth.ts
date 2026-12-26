import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Config } from "./config.js";
import { deriveKey } from "./keys.js";
import type { SiteId, SiteName } from "./ports.js";

/**
 * The signed and sealed values of the site sign-in flow
 * (spec/milestone-2/site-sign-in.md): the `ds_site` session cookie, site
 * tokens and the `ds_auth` cookie. Each uses its own key, derived from
 * DROPSITE_AUTH_SECRET.
 */

export interface SiteSessionClaims {
  site: SiteName;
  sid: SiteId;
  sub: string;
  /** Issued at, in seconds. */
  iat: number;
}

export interface SiteTokenClaims {
  site: SiteName;
  sid: SiteId;
  sub: string;
  /** Expiry, in seconds. */
  exp: number;
}

/** What the `ds_auth` cookie carries between `/_ds/login` and `/_ds/callback`. */
export interface AuthFlowState {
  site: SiteName;
  state: string;
  verifier: string;
  return: string;
  /** Expiry, in seconds. */
  exp: number;
}

export const SITE_TOKEN_PREFIX = "ds_site_";

function hmac(key: Buffer, data: string): string {
  return createHmac("sha256", key).update(data, "utf8").digest("base64url");
}

function sameString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeJson(part: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return null;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function isClaims(
  value: unknown,
  timeField: "iat" | "exp",
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.site === "string" &&
    typeof v.sid === "string" &&
    typeof v.sub === "string" &&
    typeof v[timeField] === "number" &&
    Number.isInteger(v[timeField])
  );
}

/** base64url SHA-256 of a PKCE verifier (S256). */
export function s256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Random bytes as base64url. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function createSiteAuth(config: Pick<Config, "authSecret">) {
  const sessionKey = deriveKey(config.authSecret, "dropsite site session v1");
  const tokenKey = deriveKey(config.authSecret, "dropsite site token v1");
  const authCookieKey = deriveKey(config.authSecret, "dropsite auth cookie v1");

  return {
    /** `v1.<payload>.<signature>` for the `ds_site` cookie. */
    signSession(claims: SiteSessionClaims): string {
      const payload = encodeJson({
        site: claims.site,
        sid: claims.sid,
        sub: claims.sub,
        iat: claims.iat,
      });
      return `v1.${payload}.${hmac(sessionKey, `v1.${payload}`)}`;
    },

    /** The claims of a well-signed session cookie, or null. Checks no times. */
    verifySession(value: string | undefined): SiteSessionClaims | null {
      if (!value || value.length > 2048) return null;
      const parts = value.split(".");
      if (parts.length !== 3 || parts[0] !== "v1") return null;
      const [, payload, signature] = parts as [string, string, string];
      if (!sameString(signature, hmac(sessionKey, `v1.${payload}`)))
        return null;
      const claims = decodeJson(payload);
      return isClaims(claims, "iat")
        ? (claims as unknown as SiteSessionClaims)
        : null;
    },

    /** `ds_site_<payload>.<signature>`. */
    signToken(claims: SiteTokenClaims): string {
      const payload = encodeJson({
        site: claims.site,
        sid: claims.sid,
        sub: claims.sub,
        exp: claims.exp,
      });
      return `${SITE_TOKEN_PREFIX}${payload}.${hmac(tokenKey, payload)}`;
    },

    /** The claims of a well-signed site token, or null. Checks no times. */
    verifyToken(token: string): SiteTokenClaims | null {
      if (!token.startsWith(SITE_TOKEN_PREFIX) || token.length > 2048)
        return null;
      const parts = token.slice(SITE_TOKEN_PREFIX.length).split(".");
      if (parts.length !== 2) return null;
      const [payload, signature] = parts as [string, string];
      if (!sameString(signature, hmac(tokenKey, payload))) return null;
      const claims = decodeJson(payload);
      return isClaims(claims, "exp")
        ? (claims as unknown as SiteTokenClaims)
        : null;
    },

    /** The `ds_auth` cookie value: AES-256-GCM, so it is secret and tamper-proof. */
    sealFlow(state: AuthFlowState): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", authCookieKey, iv);
      const body = Buffer.concat([
        cipher.update(JSON.stringify(state), "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, body, cipher.getAuthTag()]).toString(
        "base64url",
      );
    },

    /** The flow state of an untampered `ds_auth` cookie, or null. Checks no times. */
    openFlow(value: string | undefined): AuthFlowState | null {
      if (!value || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value))
        return null;
      const raw = Buffer.from(value, "base64url");
      if (raw.length < 12 + 16 + 2) return null;
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          authCookieKey,
          raw.subarray(0, 12),
        );
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        const text = Buffer.concat([
          decipher.update(raw.subarray(12, raw.length - 16)),
          decipher.final(),
        ]).toString("utf8");
        const state = JSON.parse(text) as Record<string, unknown>;
        if (
          typeof state.site !== "string" ||
          typeof state.state !== "string" ||
          typeof state.verifier !== "string" ||
          typeof state.return !== "string" ||
          typeof state.exp !== "number"
        )
          return null;
        return state as unknown as AuthFlowState;
      } catch {
        return null;
      }
    },
  };
}

export type SiteAuth = ReturnType<typeof createSiteAuth>;
