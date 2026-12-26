import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { DEFAULT_LIMITS } from "../src/limits.js";
import { TEST_AUTH_SECRET, TEST_SECRET } from "./helpers.js";

const BASE = {
  DROPSITE_UPLOAD_SECRET: TEST_SECRET,
  DROPSITE_AUTH_SECRET: TEST_AUTH_SECRET,
};

describe("loadConfig", () => {
  test("M1-DOCKER-003 refuses to start without DROPSITE_UPLOAD_SECRET", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/DROPSITE_UPLOAD_SECRET/);
  });

  test("M1-DOCKER-003 refuses an upload secret shorter than 32 bytes", () => {
    expect(() =>
      loadConfig({ DROPSITE_UPLOAD_SECRET: "x".repeat(31) }),
    ).toThrow(/DROPSITE_UPLOAD_SECRET/);
    expect(() =>
      loadConfig({
        DROPSITE_UPLOAD_SECRET: "x".repeat(32),
        DROPSITE_AUTH_SECRET: TEST_AUTH_SECRET,
      }),
    ).not.toThrow();
  });

  test("uses the documented defaults", () => {
    const config = loadConfig(BASE);
    expect(config.apiOrigin).toBe("http://api.localhost:8080");
    expect(config.apiBaseUrl).toBe("http://api.localhost:8080/v1");
    expect(config.appsDomain).toBe("apps.localhost");
    expect(config.extraReservedNames).toEqual([]);
    expect(config.limits).toEqual(DEFAULT_LIMITS);
  });

  test("reads limit overrides and extra reserved names", () => {
    const config = loadConfig({
      ...BASE,
      DROPSITE_MAX_FILE_BYTES: "1024",
      DROPSITE_RATE_DEPLOYS_PER_HOUR: "3",
      DROPSITE_NAME_COOLDOWN_DAYS: "0",
      DROPSITE_RESERVED_NAMES: " medium, Blog ,,",
      DROPSITE_API_ORIGIN: "https://api.example.com/",
      DROPSITE_APPS_DOMAIN: "Apps.Example.com",
    });
    expect(config.limits.maxFileBytes).toBe(1024);
    expect(config.limits.deploysPerHour).toBe(3);
    expect(config.limits.nameCooldownDays).toBe(0);
    expect(config.extraReservedNames).toEqual(["medium", "blog"]);
    expect(config.apiOrigin).toBe("https://api.example.com");
    expect(config.appsDomain).toBe("apps.example.com");
  });

  test("rejects malformed limit values, naming the setting", () => {
    for (const value of ["abc", "-1", "1.5", "0"]) {
      expect(() =>
        loadConfig({
          ...BASE,
          DROPSITE_MAX_FILE_BYTES: value,
        }),
      ).toThrow(/DROPSITE_MAX_FILE_BYTES/);
    }
  });

  test("rejects an API origin with a path", () => {
    expect(() =>
      loadConfig({
        ...BASE,
        DROPSITE_API_ORIGIN: "https://api.example.com/v1",
      }),
    ).toThrow(/DROPSITE_API_ORIGIN/);
  });

  test("refuses the placeholder Postgres password outside localhost", () => {
    const base = {
      ...BASE,
      DATABASE_URL: "postgres://dropsite:change-me@postgres:5432/dropsite",
    };
    expect(() => loadConfig(base)).not.toThrow();
    expect(() =>
      loadConfig({ ...base, DROPSITE_API_ORIGIN: "https://api.example.com" }),
    ).toThrow(/change-me/);
    expect(() =>
      loadConfig({
        ...BASE,
        POSTGRES_PASSWORD: "change-me",
        DROPSITE_API_ORIGIN: "https://api.example.com",
      }),
    ).toThrow(/POSTGRES_PASSWORD/);
  });

  test("M2-DOCKER-001 refuses a missing, short or reused DROPSITE_AUTH_SECRET", () => {
    for (const authSecret of [undefined, "", "y".repeat(31), TEST_SECRET]) {
      const env: Record<string, string> = {
        DROPSITE_UPLOAD_SECRET: TEST_SECRET,
      };
      if (authSecret !== undefined) env.DROPSITE_AUTH_SECRET = authSecret;
      expect(() => loadConfig(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow(/DROPSITE_AUTH_SECRET/);
    }
    expect(() => loadConfig(BASE)).not.toThrow();
  });

  test("M2-DOCKER-002 refuses half-configured OAuth providers and email delivery", () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ DROPSITE_GITHUB_CLIENT_ID: "id" }, /DROPSITE_GITHUB_CLIENT_SECRET/],
      [{ DROPSITE_GITHUB_CLIENT_SECRET: "s" }, /DROPSITE_GITHUB_CLIENT_ID/],
      [{ DROPSITE_GOOGLE_CLIENT_ID: "id" }, /DROPSITE_GOOGLE_CLIENT_SECRET/],
      [{ DROPSITE_SMTP_URL: "smtp://mailpit:1025" }, /DROPSITE_MAIL_FROM/],
      [
        { DROPSITE_SMTP_URL: "http://x", DROPSITE_MAIL_FROM: "a@b.co" },
        /DROPSITE_SMTP_URL/,
      ],
    ];
    for (const [env, message] of cases) {
      expect(() => loadConfig({ ...BASE, ...env })).toThrow(message);
    }
    const config = loadConfig({
      ...BASE,
      DROPSITE_GITHUB_CLIENT_ID: "id",
      DROPSITE_GITHUB_CLIENT_SECRET: "secret",
      DROPSITE_SMTP_URL: "smtp://mailpit:1025",
      DROPSITE_MAIL_FROM: "dropsite@example.com",
    });
    expect(config.oauth.github).toEqual({
      clientId: "id",
      clientSecret: "secret",
    });
    expect(config.oauth.google).toBeNull();
    expect(config.mail).toEqual({
      smtpUrl: "smtp://mailpit:1025",
      from: "dropsite@example.com",
    });
  });

  test("reads the milestone 2 policies and their defaults", () => {
    const defaults = loadConfig(BASE);
    expect(defaults.signup).toBe("open");
    expect(defaults.publishers).toBe("approved");
    expect(defaults.internalPort).toBe(3001);
    expect(defaults.mail).toBeNull();
    const custom = loadConfig({
      ...BASE,
      DROPSITE_SIGNUP: "closed",
      DROPSITE_PUBLISHERS: "all",
      DROPSITE_MAX_DOCUMENTS_PER_SITE: "5",
      DROPSITE_EDGE_SESSION_SECONDS: "5",
    });
    expect(custom.signup).toBe("closed");
    expect(custom.publishers).toBe("all");
    expect(custom.limits.maxDocumentsPerSite).toBe(5);
    expect(custom.limits.edgeSessionSeconds).toBe(5);
    expect(() => loadConfig({ ...BASE, DROPSITE_SIGNUP: "maybe" })).toThrow(
      /DROPSITE_SIGNUP/,
    );
  });
});
