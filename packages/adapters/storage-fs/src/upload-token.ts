import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * What an upload token binds, until `exp`: one blob of one deploy of one
 * site, or the content of one user file of one site incarnation.
 */
export type UploadClaims =
  | {
      kind: "deploy";
      site: string;
      deployId: string;
      hash: string;
      size: number;
      /** Expiry, in seconds since the epoch. */
      exp: number;
    }
  | {
      kind: "file";
      site: string;
      siteId: string;
      fileId: string;
      contentType: string;
      hash: string;
      size: number;
      exp: number;
    };

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`dropsite-upload.v1.${payload}`)
    .digest("base64url");
}

/** `<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`. */
export function createUploadToken(
  claims: UploadClaims,
  secret: string,
): string {
  const fields =
    claims.kind === "deploy"
      ? { s: claims.site, d: claims.deployId }
      : {
          k: "f",
          s: claims.site,
          i: claims.siteId,
          f: claims.fileId,
          t: claims.contentType,
        };
  const payload = Buffer.from(
    JSON.stringify({
      ...fields,
      h: claims.hash,
      z: claims.size,
      e: claims.exp,
    }),
  ).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export type VerifyResult =
  | { ok: true; claims: UploadClaims }
  | { ok: false; reason: "malformed" | "signature" | "expired" };

/**
 * Checks the signature over the exact token text (so a token that differs
 * by one character never verifies, even where base64url would decode to the
 * same bytes), then the expiry.
 */
export function verifyUploadToken(
  token: string,
  secret: string,
  now: Date,
): VerifyResult {
  const parts = token.split(".");
  if (
    parts.length !== 2 ||
    !/^[A-Za-z0-9_-]+$/.test(parts[0]!) ||
    !/^[A-Za-z0-9_-]{43}$/.test(parts[1]!)
  ) {
    return { ok: false, reason: "malformed" };
  }
  const [payload, signature] = parts as [string, string];
  const expected = Buffer.from(sign(payload, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: "signature" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const c = raw as Record<string, unknown>;
  if (
    typeof c.s !== "string" ||
    typeof c.h !== "string" ||
    typeof c.z !== "number" ||
    typeof c.e !== "number"
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (now.getTime() >= c.e * 1000) return { ok: false, reason: "expired" };
  if (c.k === "f") {
    if (
      typeof c.i !== "string" ||
      typeof c.f !== "string" ||
      typeof c.t !== "string"
    )
      return { ok: false, reason: "malformed" };
    return {
      ok: true,
      claims: {
        kind: "file",
        site: c.s,
        siteId: c.i,
        fileId: c.f,
        contentType: c.t,
        hash: c.h,
        size: c.z,
        exp: c.e,
      },
    };
  }
  if (typeof c.d !== "string" || c.k !== undefined)
    return { ok: false, reason: "malformed" };
  return {
    ok: true,
    claims: {
      kind: "deploy",
      site: c.s,
      deployId: c.d,
      hash: c.h,
      size: c.z,
      exp: c.e,
    },
  };
}
