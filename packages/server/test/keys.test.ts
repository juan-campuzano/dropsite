import { describe, expect, test } from "vitest";
import { deriveKey } from "../src/keys.js";

describe("deriveKey", () => {
  test("derives a distinct 32-byte key per purpose and per secret", () => {
    const a = deriveKey("s".repeat(32), "dropsite site session v1");
    const b = deriveKey("s".repeat(32), "dropsite site token v1");
    const c = deriveKey("t".repeat(32), "dropsite site session v1");
    expect(a).toHaveLength(32);
    expect(a.equals(b)).toBe(false);
    expect(a.equals(c)).toBe(false);
    expect(
      a.equals(deriveKey("s".repeat(32), "dropsite site session v1")),
    ).toBe(true);
  });
});
