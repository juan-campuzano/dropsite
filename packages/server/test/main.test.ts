import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

function runServer(env: Record<string, string>) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: packageDir,
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("dropsite-server start-up", () => {
  test("M1-DOCKER-003 exits non-zero naming DROPSITE_UPLOAD_SECRET when it is unset", () => {
    const result = runServer({});
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.stderr).toContain("DROPSITE_UPLOAD_SECRET");
  });

  test("M1-DOCKER-003 exits non-zero naming DROPSITE_UPLOAD_SECRET when it is too short", () => {
    const result = runServer({ DROPSITE_UPLOAD_SECRET: "too-short" });
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.stderr).toContain("DROPSITE_UPLOAD_SECRET");
  });
});
