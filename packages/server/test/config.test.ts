import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { DEFAULT_LIMITS } from "../src/limits.js";
import { TEST_SECRET } from "./helpers.js";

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
      loadConfig({ DROPSITE_UPLOAD_SECRET: "x".repeat(32) }),
    ).not.toThrow();
  });

  test("uses the documented defaults", () => {
    const config = loadConfig({ DROPSITE_UPLOAD_SECRET: TEST_SECRET });
    expect(config.apiOrigin).toBe("http://api.localhost:8080");
    expect(config.apiBaseUrl).toBe("http://api.localhost:8080/v1");
    expect(config.appsDomain).toBe("apps.localhost");
    expect(config.extraReservedNames).toEqual([]);
    expect(config.limits).toEqual(DEFAULT_LIMITS);
  });

  test("reads limit overrides and extra reserved names", () => {
    const config = loadConfig({
      DROPSITE_UPLOAD_SECRET: TEST_SECRET,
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
          DROPSITE_UPLOAD_SECRET: TEST_SECRET,
          DROPSITE_MAX_FILE_BYTES: value,
        }),
      ).toThrow(/DROPSITE_MAX_FILE_BYTES/);
    }
  });

  test("rejects an API origin with a path", () => {
    expect(() =>
      loadConfig({
        DROPSITE_UPLOAD_SECRET: TEST_SECRET,
        DROPSITE_API_ORIGIN: "https://api.example.com/v1",
      }),
    ).toThrow(/DROPSITE_API_ORIGIN/);
  });

  test("refuses the placeholder Postgres password outside localhost", () => {
    const base = {
      DROPSITE_UPLOAD_SECRET: TEST_SECRET,
      DATABASE_URL: "postgres://dropsite:change-me@postgres:5432/dropsite",
    };
    expect(() => loadConfig(base)).not.toThrow();
    expect(() =>
      loadConfig({ ...base, DROPSITE_API_ORIGIN: "https://api.example.com" }),
    ).toThrow(/change-me/);
    expect(() =>
      loadConfig({
        DROPSITE_UPLOAD_SECRET: TEST_SECRET,
        POSTGRES_PASSWORD: "change-me",
        DROPSITE_API_ORIGIN: "https://api.example.com",
      }),
    ).toThrow(/POSTGRES_PASSWORD/);
  });
});
