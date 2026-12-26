import * as fs from "node:fs/promises";
import { beforeEach, describe, expect, test } from "vitest";
import {
  API_URL,
  cli,
  configFile,
  loggedIn,
  world,
  type World,
} from "./helpers.js";

describe("CLI account and listing commands", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  test("M1-CLI-001 login --with-token stores the API URL and token with mode 0600", async () => {
    const res = await cli(w, ["login", "--with-token", "--api-url", API_URL], {
      stdin: `${w.ana.token}\n`,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Logged in as Ana (ana@example.com).");
    expect(JSON.parse(await fs.readFile(configFile(w), "utf8"))).toEqual({
      apiUrl: API_URL,
      token: w.ana.token,
    });
    expect((await fs.stat(configFile(w))).mode & 0o777).toBe(0o600);
  });

  test("login --json prints the user and API URL", async () => {
    const res = await cli(
      w,
      ["login", "--with-token", "--api-url", `${API_URL}/`, "--json"],
      { stdin: w.ana.token },
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      user: {
        id: w.ana.id,
        name: "Ana",
        email: "ana@example.com",
        image: null,
        emailVerified: true,
        canPublish: true,
      },
      apiUrl: API_URL,
    });
  });

  test("M1-CLI-002 an invalid token exits 3 and leaves the config untouched", async () => {
    const none = await cli(w, ["login", "--with-token", "--api-url", API_URL], {
      stdin: "ds_pat_nope\n",
    });
    expect(none.code).toBe(3);
    expect(none.stderr).toContain("Invalid token.");
    await expect(fs.access(configFile(w))).rejects.toThrow();

    await loggedIn(w);
    const before = await fs.readFile(configFile(w), "utf8");
    const res = await cli(w, ["login", "--with-token", "--api-url", API_URL], {
      stdin: `ds_pat_${"x".repeat(43)}`,
    });
    expect(res.code).toBe(3);
    expect(await fs.readFile(configFile(w), "utf8")).toBe(before);
  });

  test("login without --with-token and without a terminal is a usage error", async () => {
    expect((await cli(w, ["login", "--api-url", API_URL])).code).toBe(2);
    expect(
      (await cli(w, ["login", "--with-token"], { stdin: w.ana.token })).code,
    ).toBe(2);
  });

  test("login on a terminal prompts for the URL and the hidden token", async () => {
    const res = await cli(w, ["login"], {
      tty: true,
      answers: [API_URL, w.ana.token],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("API URL");
    expect(JSON.parse(await fs.readFile(configFile(w), "utf8")).token).toBe(
      w.ana.token,
    );
  });

  test("M1-CLI-021 login never prints the token", async () => {
    for (const args of [
      ["login", "--with-token", "--api-url", API_URL],
      ["login", "--with-token", "--api-url", API_URL, "--json"],
    ]) {
      const res = await cli(w, args, { stdin: w.ana.token });
      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain(w.ana.token);
      expect(res.stderr).not.toContain(w.ana.token);
    }
  });

  test("logout removes the token and keeps the API URL; it succeeds without a token too", async () => {
    await loggedIn(w);
    const res = await cli(w, ["logout"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Logged out.");
    expect(JSON.parse(await fs.readFile(configFile(w), "utf8"))).toEqual({
      apiUrl: API_URL,
    });
    expect((await cli(w, ["logout"])).code).toBe(0);
  });

  test("M1-CLI-003 ls without a token exits 3 and explains how to log in", async () => {
    const res = await cli(w, ["ls"]);
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("dropsite login");
    expect(res.stdout).toBe("");
  });

  test("M1-CLI-004 DROPSITE_TOKEN wins over the stored token", async () => {
    await loggedIn(w, "ana");
    await w.registry.claimSite("bens-site", w.ben.id, {
      now: new Date(),
      maxSites: 20,
      visibility: "public",
    });
    await w.registry.claimSite("anas-site", w.ana.id, {
      now: new Date(),
      maxSites: 20,
      visibility: "public",
    });
    const res = await cli(w, ["ls", "--json"], {
      env: { DROPSITE_TOKEN: w.ben.token },
    });
    expect(res.code).toBe(0);
    expect(
      (JSON.parse(res.stdout) as { sites: Array<{ name: string }> }).sites.map(
        (s) => s.name,
      ),
    ).toEqual(["bens-site"]);
  });

  test("--api-url wins over DROPSITE_API_URL, which wins over the stored URL", async () => {
    await loggedIn(w);
    await cli(w, ["ls"], {
      env: { DROPSITE_API_URL: "http://env.example/v1" },
    });
    expect(w.requests.at(-1)!.url).toBe("http://env.example/v1/sites");
    await cli(w, ["ls", "--api-url", "http://flag.example/v1"], {
      env: { DROPSITE_API_URL: "http://env.example/v1" },
    });
    expect(w.requests.at(-1)!.url).toBe("http://flag.example/v1/sites");
  });

  test("ls prints a table sorted by name, or nothing with a note on stderr", async () => {
    await loggedIn(w);
    const empty = await cli(w, ["ls"]);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toContain("No sites yet.");
    for (const name of ["zed-site", "alpha-site"])
      await w.registry.claimSite(name, w.ana.id, {
        now: new Date(),
        maxSites: 20,
        visibility: "public",
      });
    const res = await cli(w, ["ls"]);
    const lines = res.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^NAME\s+URL\s+DEPLOYED$/);
    expect(lines[1]).toMatch(
      /^alpha-site\s+http:\/\/alpha-site\.apps\.localhost:8080\/\s+never$/,
    );
    expect(lines[2]).toMatch(/^zed-site/);
  });

  test("M1-CLI-017 rm needs --yes without a terminal; with --yes it deletes", async () => {
    await loggedIn(w);
    await w.registry.claimSite("rm-site", w.ana.id, {
      now: new Date(),
      maxSites: 20,
      visibility: "public",
    });
    const refused = await cli(w, ["rm", "rm-site"]);
    expect(refused.code).toBe(2);
    expect(await w.registry.getSite("rm-site")).not.toBeNull();
    const res = await cli(w, ["rm", "rm-site", "--yes"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Deleted rm-site.");
    expect(await w.registry.getSite("rm-site")).toBeNull();
  });

  test("rm on a terminal deletes only when the typed name matches", async () => {
    await loggedIn(w);
    await w.registry.claimSite("tty-site", w.ana.id, {
      now: new Date(),
      maxSites: 20,
      visibility: "public",
    });
    expect(
      (await cli(w, ["rm", "tty-site"], { tty: true, answers: ["nope"] })).code,
    ).toBe(1);
    expect(await w.registry.getSite("tty-site")).not.toBeNull();
    expect(
      (
        await cli(w, ["rm", "tty-site", "--json"], {
          tty: true,
          answers: ["tty-site"],
        })
      ).stdout,
    ).toBe('{"deleted":"tty-site"}\n');
  });

  test("rm of a site that is not the caller's exits 1 with site_not_found", async () => {
    await loggedIn(w);
    const res = await cli(w, ["rm", "nobody-site", "--yes", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("site_not_found");
  });

  test("an API 401 exits 3", async () => {
    await loggedIn(w);
    await w.registry.revokeAccessToken("tok_ana", { now: new Date() });
    expect((await cli(w, ["ls"])).code).toBe(3);
  });

  test("M1-CLI-020 a failing command with --json prints exactly one JSON error object on stdout", async () => {
    const failures = [
      await cli(w, ["ls", "--json"]),
      await cli(w, ["rm", "--json"]),
      await cli(w, ["frobnicate", "--json"]),
      await cli(w, ["ls", "--json", "--bogus"]),
      await cli(w, ["rm", "Bad_Name", "--yes", "--json"]),
    ];
    for (const res of failures) {
      expect(res.code).not.toBe(0);
      const lines = res.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      const body = JSON.parse(lines[0]!) as {
        error: { code: string; message: string };
      };
      expect(Object.keys(body)).toEqual(["error"]);
      expect(typeof body.error.code).toBe("string");
      expect(body.error.message.length).toBeGreaterThan(0);
    }
  });

  test("M1-CLI-022 an unknown command or flag exits 2 and shows usage on stderr", async () => {
    for (const args of [
      ["frobnicate"],
      ["ls", "--bogus"],
      ["ls", "--yes"],
      [],
    ]) {
      const res = await cli(w, args);
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stderr).toContain("Usage: dropsite");
    }
  });

  test("--help and --version exit 0", async () => {
    expect((await cli(w, ["--help"])).stdout).toContain("Usage: dropsite");
    expect((await cli(w, ["ls", "-h"])).code).toBe(0);
    expect((await cli(w, ["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});

describe("network rules", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await loggedIn(w);
  });

  const failingFirst = (
    statuses: number[],
    headers: Record<string, string> = {},
  ) => {
    const real = w.fetch;
    let calls = 0;
    w.fetch = async (input, init) => {
      const status = statuses[calls++];
      if (status === undefined) return real(input, init);
      if (status === 0) throw new TypeError("fetch failed");
      return new Response(
        JSON.stringify({ error: { code: "x", message: `status ${status}` } }),
        { status, headers },
      );
    };
    return () => calls;
  };

  test("5xx answers and network errors are retried up to 3 times", async () => {
    const calls = failingFirst([503, 0, 502]);
    expect((await cli(w, ["ls"])).code).toBe(0);
    expect(calls()).toBe(4);
  });

  test("after 3 retries the CLI fails with the error", async () => {
    failingFirst([503, 503, 503, 503]);
    expect((await cli(w, ["ls"])).code).toBe(1);
    failingFirst([0, 0, 0, 0]);
    const res = await cli(w, ["ls", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("network_error");
  });

  test("4xx answers other than 429 are not retried", async () => {
    const calls = failingFirst([400]);
    expect((await cli(w, ["ls"])).code).toBe(1);
    expect(calls()).toBe(1);
  });

  test("429 is retried after a short Retry-After, not after a long one", async () => {
    const short = failingFirst([429], { "retry-after": "2" });
    expect((await cli(w, ["ls"])).code).toBe(0);
    expect(short()).toBe(2);
    const long = failingFirst([429], { "retry-after": "120" });
    expect((await cli(w, ["ls"])).code).toBe(1);
    expect(long()).toBe(1);
  });
});
