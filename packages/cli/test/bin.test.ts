import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

function dropsite(args: string[], env: Record<string, string> = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "dropsite-bin-"));
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/bin.ts", ...args],
    {
      cwd: packageDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, "config"),
        DROPSITE_CREDENTIAL_STORE: "file",
        ...env,
      },
      encoding: "utf8",
      input: "",
      timeout: 20_000,
    },
  );
}

describe("the dropsite binary", () => {
  test("M1-CLI-022 an unknown command exits 2 with usage on stderr", () => {
    const res = dropsite(["frobnicate"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Usage: dropsite");
  });

  test("M1-CLI-003 ls without a token exits 3", () => {
    const res = dropsite(["ls"]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("dropsite login");
  });
});
