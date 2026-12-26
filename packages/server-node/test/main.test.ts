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

  test("M2-DOCKER-001 exits non-zero naming DROPSITE_AUTH_SECRET when it is unset, short or reused", () => {
    const upload = "0123456789abcdef0123456789abcdef";
    for (const auth of [undefined, "too-short", upload]) {
      const env: Record<string, string> = {
        DROPSITE_UPLOAD_SECRET: upload,
        DATABASE_URL: "postgres://localhost/none",
      };
      if (auth !== undefined) env.DROPSITE_AUTH_SECRET = auth;
      const result = runServer(env);
      expect(result.status).not.toBe(0);
      expect(result.status).not.toBeNull();
      expect(result.stderr).toContain("DROPSITE_AUTH_SECRET");
    }
  });

  test("M2-DOCKER-002 exits non-zero naming the missing half of a provider or of email delivery", () => {
    const base = {
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef",
      DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
      DATABASE_URL: "postgres://localhost/none",
    };
    const github = runServer({ ...base, DROPSITE_GITHUB_CLIENT_ID: "id" });
    expect(github.status).not.toBe(0);
    expect(github.stderr).toContain("DROPSITE_GITHUB_CLIENT_SECRET");
    const smtp = runServer({
      ...base,
      DROPSITE_SMTP_URL: "smtp://mailpit:1025",
    });
    expect(smtp.status).not.toBe(0);
    expect(smtp.stderr).toContain("DROPSITE_MAIL_FROM");
  });

  test("exits non-zero when DATABASE_URL is unset", () => {
    const result = runServer({
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef",
      DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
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
