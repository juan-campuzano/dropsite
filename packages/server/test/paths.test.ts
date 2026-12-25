import { describe, expect, test } from "vitest";
import { checkPath } from "../src/paths.js";

describe("checkPath", () => {
  test("M1-PATH-001 invalid paths have the documented reason", () => {
    const cases: Array<[string, string]> = [
      ["/index.html", "absolute"],
      ["a//b", "empty_segment"],
      ["a/", "empty_segment"],
      ["./a", "dot_segment"],
      ["a/./b", "dot_segment"],
      ["../a", "dot_segment"],
      ["a/../b", "dot_segment"],
      ["a\\b", "backslash"],
      ["a\u0000b", "control_character"],
      ["a\u001fb", "control_character"],
      ["a\u007fb", "control_character"],
      [`${"a/".repeat(512)}b`, "too_long"],
      ["x".repeat(256), "segment_too_long"],
      ["_ds/x", "reserved_prefix"],
      ["_ds", "reserved_prefix"],
      ["a\ud800b", "invalid_utf8"],
    ];
    for (const [path, reason] of cases)
      expect(checkPath(path), JSON.stringify(path).slice(0, 40)).toBe(reason);
    expect(Buffer.byteLength(`${"a/".repeat(512)}b`)).toBe(1025);
  });

  test("M1-PATH-002 valid paths are accepted", () => {
    const long = `${"abcdefghi/".repeat(102)}abcd`;
    expect(Buffer.byteLength(long)).toBe(1024);
    for (const path of [
      ".well-known/security.txt",
      "assets/Logo.PNG",
      "docs/español.html",
      long,
      "_dsx/a.txt",
      "x".repeat(255),
      "a😀.txt",
    ]) {
      expect(checkPath(path), path.slice(0, 30)).toBeNull();
    }
  });

  test("M1-PATH-003 paths are case-sensitive and distinct", () => {
    expect(checkPath("Index.html")).toBeNull();
    expect(checkPath("index.html")).toBeNull();
  });
});
