import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { BUILT_IN_RESERVED_NAMES } from "@dropsite/server";
import { RESERVED_NAMES } from "../src/index.js";

describe("reserved names", () => {
  test("the Caddy entrypoint and the edge package use the server's built-in list", async () => {
    const script = await readFile(
      new URL("../../../deploy/docker/caddy-entrypoint.sh", import.meta.url),
      "utf8",
    );
    const builtin = /^builtin="([^"]+)"$/m.exec(script)![1]!.split(" ");
    expect(new Set(builtin)).toEqual(new Set(BUILT_IN_RESERVED_NAMES));
    expect(new Set(RESERVED_NAMES)).toEqual(new Set(BUILT_IN_RESERVED_NAMES));
  });
});
