import { hkdfSync } from "node:crypto";

/**
 * Purposes of the keys derived from DROPSITE_AUTH_SECRET
 * (spec/milestone-2/site-sign-in.md). Each purpose gets its own key, so a
 * value signed for one can never be accepted as another.
 */
export type KeyPurpose =
  | "dropsite site session v1"
  | "dropsite site token v1"
  | "dropsite auth cookie v1"
  | "dropsite realtime ticket v1"
  | "dropsite platform session v1";

/** A 32-byte key for `purpose`, derived with HKDF-SHA256. */
export function deriveKey(secret: string, purpose: KeyPurpose): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.alloc(0),
      purpose,
      32,
    ),
  );
}
