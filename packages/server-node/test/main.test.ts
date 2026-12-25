import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

function runServer(env: Record<string, string>, args: string[] = []) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/main.ts", ...args],
    {
      cwd: packageDir,
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
      timeout: 20_000,
    },
  );
}

describe("dropsite-server start-up", () => {
  test("M1-DOCKER-003 exits non-zero naming DROPSITE_UPLOAD_SECRET when it is unset", () => {
    const result = runServer({ DATABASE_URL: "postgres://localhost/none" });
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.stderr).toContain("DROPSITE_UPLOAD_SECRET");
  });

  test("M1-DOCKER-003 exits non-zero naming DROPSITE_UPLOAD_SECRET when it is too short", () => {
    const result = runServer({
      DROPSITE_UPLOAD_SECRET: "too-short",
      DATABASE_URL: "postgres://localhost/none",
    });
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.stderr).toContain("DROPSITE_UPLOAD_SECRET");
  });

  test("exits non-zero when DATABASE_URL is unset", () => {
    const result = runServer({
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL");
  });

  test("--help prints the admin usage", () => {
    const result = runServer({}, ["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("tokens revoke");
  });
});
