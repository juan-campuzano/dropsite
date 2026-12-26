import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { systemKeychain } from "../src/keychain.js";
import {
  API_URL,
  brokenKeychain,
  cli,
  configFile,
  loggedIn,
  memoryKeychain,
  world,
  type RunOptions,
  type World,
} from "./helpers.js";

/** The user code the CLI printed, as the approval page normalizes it. */
function userCodeIn(stderr: string): string {
  const match = /check that it shows ([A-Z]{4}-[A-Z]{4})\./.exec(stderr);
  if (!match) throw new Error(`no user code in: ${stderr}`);
  return match[1]!.replace("-", "");
}

/** Approves (or denies) the code on the first poll wait, as a person on /device would. */
function decideOnFirstSleep(w: World, approve: boolean): RunOptions["onSleep"] {
  let done = false;
  return async (_ms, stderr) => {
    if (done) return;
    done = true;
    const decided = await w.registry.decideDeviceCode(
      userCodeIn(stderr),
      approve ? { approve: true, userId: w.ana.id } : { approve: false },
      { now: w.clock() },
    );
    expect(decided).toBe(true);
  };
}

async function readConfigFile(w: World): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(configFile(w), "utf8")) as Record<
    string,
    unknown
  >;
}

async function folder(
  w: World,
  name: string,
  files: Record<string, string>,
): Promise<string> {
  const dir = path.join(w.home, name);
  await fs.mkdir(dir, { recursive: true });
  for (const [p, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await fs.writeFile(path.join(dir, p), content);
  }
  return dir;
}

const status = async (w: World, token: string) =>
  (
    await w.app.request(`${API_URL}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  ).status;

describe("dropsite login with the device flow", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  test("M2-CLI-001 login --no-browser without a terminal shows the URL and code, then logs in once approved", async () => {
    const keychain = memoryKeychain();
    const opened: string[] = [];
    const res = await cli(w, ["login", "--no-browser", "--api-url", API_URL], {
      keychain,
      opened,
      stdoutTTY: true,
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(
      /^Open http:\/\/api\.localhost:8080\/device\?code=[A-Z]{4}-[A-Z]{4} and check that it shows [A-Z]{4}-[A-Z]{4}\.\n/,
    );
    expect(res.stderr).toContain("Logged in as Ana (ana@example.com).");
    expect(opened).toEqual([]);

    const who = await cli(w, ["whoami"], { keychain });
    expect(who.code).toBe(0);
    expect(who.stdout).toBe("Ana ana@example.com\n");
    const json = await cli(w, ["whoami", "--json"], { keychain });
    expect(JSON.parse(json.stdout).user).toMatchObject({
      id: w.ana.id,
      name: "Ana",
    });

    // The CLI token is labeled with the host and has kind cli.
    const tokens = await w.registry.listAccountTokens(w.ana.id);
    expect(tokens.find((t) => t.kind === "cli")?.label).toBe(
      "dropsite CLI on test-host",
    );
  });

  test("a terminal on stdout opens the browser unless --no-browser", async () => {
    const opened: string[] = [];
    const res = await cli(w, ["login", "--api-url", API_URL], {
      keychain: memoryKeychain(),
      opened,
      stdoutTTY: true,
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/\/device\?code=/);
  });

  test("login --json prints the user and API URL", async () => {
    const res = await cli(w, ["login", "--api-url", API_URL, "--json"], {
      keychain: memoryKeychain(),
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      user: { id: w.ana.id, name: "Ana", email: "ana@example.com" },
      apiUrl: API_URL,
    });
  });

  test("M2-CLI-002 a denied login exits 1 with login_denied and stores nothing", async () => {
    const keychain = memoryKeychain();
    const res = await cli(w, ["login", "--api-url", API_URL, "--json"], {
      keychain,
      onSleep: decideOnFirstSleep(w, false),
    });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("login_denied");
    expect(keychain.entries.size).toBe(0);
    await expect(fs.access(configFile(w))).rejects.toThrow();
  });

  test("M2-CLI-003 an expired code exits 1 with login_expired", async () => {
    const res = await cli(w, ["login", "--api-url", API_URL, "--json"], {
      keychain: memoryKeychain(),
      onSleep: () => w.clock.advance(11 * 60 * 1000),
    });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("login_expired");
    await expect(fs.access(configFile(w))).rejects.toThrow();
  });

  test("M2-CLI-004 after one slow_down, polls are at least 10 seconds apart and the login succeeds", async () => {
    let slowDowns = 0;
    const inner = w.fetch;
    w.fetch = async (input, init) => {
      const url = new Request(input, init).url;
      if (url.endsWith("/auth/device/token") && slowDowns === 0) {
        slowDowns++;
        return new Response(
          JSON.stringify({
            error: { code: "slow_down", message: "Polling too often." },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return inner(input, init);
    };
    const sleeps: number[] = [];
    let polls = 0;
    const res = await cli(w, ["login", "--api-url", API_URL], {
      keychain: memoryKeychain(),
      onSleep: async (ms, stderr) => {
        sleeps.push(ms);
        if (++polls === 2) {
          await w.registry.decideDeviceCode(
            userCodeIn(stderr),
            { approve: true, userId: w.ana.id },
            { now: w.clock() },
          );
        }
      },
    });
    expect(res.code).toBe(0);
    expect(slowDowns).toBe(1);
    expect(sleeps[0]).toBe(5000);
    expect(sleeps.slice(1).every((ms) => ms >= 10_000)).toBe(true);
  });

  test("M2-CLI-005 with DROPSITE_CREDENTIAL_STORE=keychain the token is in the keychain and not in the config file", async () => {
    const keychain = memoryKeychain();
    const res = await cli(w, ["login", "--api-url", API_URL], {
      keychain,
      env: { DROPSITE_CREDENTIAL_STORE: "keychain" },
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(0);
    const token = keychain.entries.get(`dropsite/${API_URL}`);
    expect(token).toMatch(/^ds_cli_/);
    expect(await readConfigFile(w)).toEqual({ apiUrl: API_URL });
    expect(await status(w, token!)).toBe(200);
  });

  test("keychain mode without a keychain fails without storing anything", async () => {
    const res = await cli(w, ["login", "--api-url", API_URL, "--json"], {
      keychain: brokenKeychain(),
      env: { DROPSITE_CREDENTIAL_STORE: "keychain" },
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("keychain_unavailable");
    await expect(fs.access(configFile(w))).rejects.toThrow();
  });

  test("M2-CLI-006 auto mode without a keychain stores the token in the config file with mode 0600 and warns once", async () => {
    const res = await cli(w, ["login", "--api-url", API_URL], {
      keychain: brokenKeychain(),
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(0);
    expect((await readConfigFile(w)).token).toMatch(/^ds_cli_/);
    expect((await fs.stat(configFile(w))).mode & 0o777).toBe(0o600);
    expect(res.stderr.match(/no keychain is available/g)).toHaveLength(1);
  });

  test("a milestone 1 token in the config file moves to the keychain on the next login", async () => {
    await loggedIn(w);
    expect((await readConfigFile(w)).token).toBe(w.ana.token);
    const keychain = memoryKeychain();
    const res = await cli(w, ["login", "--with-token"], {
      keychain,
      stdin: w.ana.token,
    });
    expect(res.code).toBe(0);
    expect(await readConfigFile(w)).toEqual({ apiUrl: API_URL });
    expect(keychain.entries.get(`dropsite/${API_URL}`)).toBe(w.ana.token);
    expect((await cli(w, ["whoami"], { keychain })).stdout).toBe(
      "Ana ana@example.com\n",
    );
  });

  test("an unknown DROPSITE_CREDENTIAL_STORE is a usage error", async () => {
    const res = await cli(w, ["whoami"], {
      env: { DROPSITE_CREDENTIAL_STORE: "vault" },
    });
    expect(res.code).toBe(2);
  });

  test("whoami without a login exits 3", async () => {
    expect(
      (await cli(w, ["whoami"], { keychain: memoryKeychain() })).code,
    ).toBe(3);
  });
});

describe("dropsite logout", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  async function deviceLogin(keychain = memoryKeychain()) {
    const res = await cli(w, ["login", "--api-url", API_URL, "--json"], {
      keychain,
      onSleep: decideOnFirstSleep(w, true),
    });
    expect(res.code).toBe(0);
    return { keychain, token: keychain.entries.get(`dropsite/${API_URL}`)! };
  }

  test("M2-CLI-007 logout revokes the token on the server and removes it locally", async () => {
    const { keychain, token } = await deviceLogin();
    const res = await cli(w, ["logout"], { keychain });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("Logged out.\n");
    expect(await status(w, token)).toBe(401);
    expect(keychain.entries.size).toBe(0);
    expect((await cli(w, ["whoami"], { keychain })).code).toBe(3);
  });

  test("M2-CLI-007 with the API unreachable, logout still removes the token, warns and exits 0", async () => {
    const { keychain, token } = await deviceLogin();
    w.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const res = await cli(w, ["logout"], { keychain });
    expect(res.code).toBe(0);
    expect(res.stderr).toMatch(/Warning: could not reach the server/);
    expect(keychain.entries.size).toBe(0);
    expect(await status(w, token)).toBe(200);
  });

  test("a token the server no longer accepts is still removed", async () => {
    await loggedIn(w);
    await w.registry.revokeAccountToken(w.ana.id, "tok_ana", {
      now: w.clock(),
    });
    const res = await cli(w, ["logout"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("no longer accepted");
    expect(await readConfigFile(w)).toEqual({ apiUrl: API_URL });
  });

  test("a token from DROPSITE_TOKEN is not revoked", async () => {
    const res = await cli(w, ["logout"], {
      env: { DROPSITE_TOKEN: w.ben.token, DROPSITE_API_URL: API_URL },
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("DROPSITE_TOKEN is set");
    expect(await status(w, w.ben.token)).toBe(200);
  });

  test("M2-CLI-008 no output of login, logout or whoami contains the token", async () => {
    const keychain = memoryKeychain();
    const outputs: string[] = [];
    for (const json of [false, true]) {
      const extra = json ? ["--json"] : [];
      const login = await cli(w, ["login", "--api-url", API_URL, ...extra], {
        keychain,
        onSleep: decideOnFirstSleep(w, true),
      });
      const token = keychain.entries.get(`dropsite/${API_URL}`)!;
      const who = await cli(w, ["whoami", ...extra], { keychain });
      const out = await cli(w, ["logout", ...extra], { keychain });
      for (const res of [login, who, out]) {
        outputs.push(res.stdout + res.stderr);
        expect(res.stdout + res.stderr).not.toContain(token);
      }
    }
    expect(outputs).toHaveLength(6);
  });
});

describe("visibility, invites and tokens", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await loggedIn(w);
  });

  test("M2-CLI-009 deploy claims new sites private and says so; --public claims them public and served", async () => {
    const dir = await folder(w, "site", { "index.html": "<h1>hi</h1>" });
    const res = await cli(w, ["deploy", dir, "--site", "new-cli-site"]);
    expect(res.code).toBe(0);
    expect((await w.registry.getSite("new-cli-site"))?.visibility).toBe(
      "private",
    );
    expect(res.stderr).toContain(
      "new-cli-site is private: only you and people you invite can open it.",
    );
    expect(w.storage.isPublic("new-cli-site")).toBe(false);

    const pub = await cli(w, [
      "deploy",
      dir,
      "--site",
      "pub-cli-site",
      "--public",
    ]);
    expect(pub.code).toBe(0);
    expect((await w.registry.getSite("pub-cli-site"))?.visibility).toBe(
      "public",
    );
    expect(pub.stderr).not.toContain("is private");
    expect(w.storage.isPublic("pub-cli-site")).toBe(true);
    expect(
      Buffer.from(
        w.storage.servedFile("pub-cli-site", "index.html")!,
      ).toString(),
    ).toBe("<h1>hi</h1>");
  });

  test("init claims with --visibility", async () => {
    const dir = await folder(w, "init", {});
    const res = await cli(
      w,
      ["init", "signed-site", "--visibility", "signed-in", "--json"],
      { cwd: dir },
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout).site.visibility).toBe("signed-in");
    const priv = await cli(w, ["init", "quiet-site", "--force"], { cwd: dir });
    expect(priv.stderr).toContain("quiet-site is private");
  });

  test("--public with a different --visibility, or an unknown visibility, is a usage error", async () => {
    const dir = await folder(w, "bad", { "index.html": "x" });
    expect(
      (
        await cli(w, [
          "deploy",
          dir,
          "--site",
          "bad-site",
          "--public",
          "--visibility",
          "private",
        ])
      ).code,
    ).toBe(2);
    expect(
      (
        await cli(w, [
          "deploy",
          dir,
          "--site",
          "bad-site",
          "--visibility",
          "open",
        ])
      ).code,
    ).toBe(2);
    expect(await w.registry.getSite("bad-site")).toBeNull();
  });

  test("M2-CLI-010 deploying an existing private site with --public keeps it private and names dropsite visibility", async () => {
    const dir = await folder(w, "site", { "index.html": "x" });
    await cli(w, ["deploy", dir, "--site", "kept-site"]);
    const res = await cli(w, [
      "deploy",
      dir,
      "--site",
      "kept-site",
      "--public",
    ]);
    expect(res.code).toBe(0);
    expect((await w.registry.getSite("kept-site"))?.visibility).toBe("private");
    expect(res.stderr).toContain("dropsite visibility");
  });

  test("M2-CLI-011 visibility prints the current value, and sets and prints a new one", async () => {
    await cli(w, ["init", "vis-site"], { cwd: await folder(w, "vis", {}) });
    const current = await cli(w, ["visibility", "--site", "vis-site"]);
    expect(current.code).toBe(0);
    expect(current.stdout).toBe("private\n");
    const set = await cli(w, ["visibility", "public", "--site", "vis-site"]);
    expect(set.code).toBe(0);
    expect(set.stdout).toBe("public\n");
    expect((await w.registry.getSite("vis-site"))?.visibility).toBe("public");
    const json = await cli(w, ["visibility", "--json"], {
      cwd: path.join(w.home, "vis"),
    });
    expect(JSON.parse(json.stdout).site).toMatchObject({
      name: "vis-site",
      visibility: "public",
    });
    expect(
      (await cli(w, ["visibility", "hidden", "--site", "vis-site"])).code,
    ).toBe(2);
  });

  test("M2-CLI-012 invite, invites and uninvite leave only ben; an invalid email exits 2 without a request", async () => {
    const dir = await folder(w, "inv", {});
    await cli(w, ["init", "inv-site"], { cwd: dir });
    const added = await cli(
      w,
      ["invite", "ben@example.com", "Dee@Example.com"],
      { cwd: dir },
    );
    expect(added.code).toBe(0);
    expect((await cli(w, ["invites"], { cwd: dir })).stdout).toBe(
      "ben@example.com\ndee@example.com\n",
    );
    const removed = await cli(w, ["uninvite", "dee@example.com"], { cwd: dir });
    expect(removed.code).toBe(0);
    const list = await cli(w, ["invites", "--json"], { cwd: dir });
    expect(
      JSON.parse(list.stdout).invites.map((i: { email: string }) => i.email),
    ).toEqual(["ben@example.com"]);

    const before = w.requests.length;
    const bad = await cli(w, ["invite", "not-an-email"], { cwd: dir });
    expect(bad.code).toBe(2);
    expect(w.requests.length).toBe(before);
  });

  test("uninvite reports an email that was not invited, goes on, and exits 1", async () => {
    const dir = await folder(w, "un", {});
    await cli(w, ["init", "un-site"], { cwd: dir });
    await cli(w, ["invite", "ben@example.com", "cid@example.com"], {
      cwd: dir,
    });
    const res = await cli(
      w,
      ["uninvite", "zed@example.com", "cid@example.com"],
      { cwd: dir },
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("zed@example.com was not invited");
    expect((await cli(w, ["invites"], { cwd: dir })).stdout).toBe(
      "ben@example.com\n",
    );
  });

  test("invite on a site that is not private notes that invites only matter for private sites", async () => {
    const dir = await folder(w, "pub", { "index.html": "x" });
    await cli(w, ["deploy", dir, "--site", "open-site", "--public"]);
    const res = await cli(w, [
      "invite",
      "ben@example.com",
      "--site",
      "open-site",
    ]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("invites only matter for private sites");
  });

  test("M2-CLI-013 token create prints the token once; list shows it without the token; revoke ends it", async () => {
    const created = await cli(w, ["token", "create", "--label", "ci"]);
    expect(created.code).toBe(0);
    expect(created.stdout).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}\n$/);
    expect(created.stderr).toContain("cannot be shown again");
    const token = created.stdout.trim();
    expect(await status(w, token)).toBe(200);

    const list = await cli(w, ["token", "list"]);
    expect(list.code).toBe(0);
    expect(list.stdout.split("\n")[0]).toMatch(
      /^ID\s+KIND\s+LABEL\s+CREATED\s+LAST USED$/,
    );
    expect(list.stdout).toContain("ci");
    expect(list.stdout).not.toContain(token);
    const json = await cli(w, ["token", "list", "--json"]);
    const id = (
      JSON.parse(json.stdout).tokens as Array<{ id: string; label: string }>
    ).find((t) => t.label === "ci")!.id;

    const revoked = await cli(w, ["token", "revoke", id]);
    expect(revoked.code).toBe(0);
    expect(await status(w, token)).toBe(401);

    const asJson = await cli(w, ["token", "create", "--label", "j", "--json"]);
    expect(JSON.parse(asJson.stdout)).toMatchObject({
      token: expect.stringMatching(/^ds_pat_/),
      label: "j",
    });
    expect((await cli(w, ["token", "create"])).code).toBe(2);
    expect((await cli(w, ["token"])).code).toBe(2);
  });

  test("M2-CLI-016 AGENTS.md and CLAUDE.md are skipped at the root only", async () => {
    const dir = await folder(w, "agents", {
      "index.html": "x",
      "AGENTS.md": "# agents",
      "CLAUDE.md": "# claude",
      "docs/AGENTS.md": "# docs agents",
    });
    w.requests.length = 0;
    const deployed = await cli(w, [
      "deploy",
      dir,
      "--site",
      "agents-site",
      "--public",
    ]);
    expect(deployed.code).toBe(0);
    const live = w.storage.servedFile("agents-site", "docs/AGENTS.md");
    expect(live).toBeDefined();
    expect(w.storage.servedFile("agents-site", "AGENTS.md")).toBeUndefined();
    expect(w.storage.servedFile("agents-site", "CLAUDE.md")).toBeUndefined();
  });

  test("M2-CLI-018 a milestone 1 config file token works with DROPSITE_CREDENTIAL_STORE=file", async () => {
    expect(await readConfigFile(w)).toEqual({
      apiUrl: API_URL,
      token: w.ana.token,
    });
    const res = await cli(w, ["ls"], {
      env: { DROPSITE_CREDENTIAL_STORE: "file" },
    });
    expect(res.code).toBe(0);
  });
});

/**
 * M2-CLI-005 on a real macOS keychain: runs in CI on macOS with
 * DROPSITE_TEST_KEYCHAIN=1, and cleans up after itself.
 */
describe.runIf(
  process.platform === "darwin" && process.env.DROPSITE_TEST_KEYCHAIN === "1",
)("the macOS keychain", () => {
  test("M2-CLI-005 the token is stored under service dropsite, not in the config file", async () => {
    const w = await world();
    const keychain = systemKeychain("darwin")!;
    try {
      const res = await cli(w, ["login", "--api-url", API_URL], {
        keychain,
        env: { DROPSITE_CREDENTIAL_STORE: "keychain" },
        onSleep: decideOnFirstSleep(w, true),
      });
      expect(res.code, res.stderr).toBe(0);
      const stored = execFileSync(
        "security",
        ["find-generic-password", "-s", "dropsite", "-a", API_URL, "-w"],
        { encoding: "utf8" },
      ).trim();
      expect(stored).toMatch(/^ds_cli_/);
      expect(await readConfigFile(w)).toEqual({ apiUrl: API_URL });
      expect(
        (
          await cli(w, ["whoami"], {
            keychain,
            env: { DROPSITE_CREDENTIAL_STORE: "keychain" },
          })
        ).stdout,
      ).toBe("Ana ana@example.com\n");
      const out = await cli(w, ["logout"], {
        keychain,
        env: { DROPSITE_CREDENTIAL_STORE: "keychain" },
      });
      expect(out.code).toBe(0);
      expect(await keychain.get(API_URL)).toBeNull();
    } finally {
      await keychain.delete(API_URL).catch(() => false);
    }
  });
});

describe("dropsite init for coding agents", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await loggedIn(w);
  });

  const SKILLS = ["deploy", "db", "files", "auth"].map(
    (s) => `.claude/skills/dropsite-${s}/SKILL.md`,
  );

  test("M2-CLI-014 init writes AGENTS.md, four skills with front matter and an index.html that loads the SDK", async () => {
    const dir = await folder(w, "agents", {});
    const res = await cli(w, ["init", "my-agents", "--json"], { cwd: dir });
    expect(res.code).toBe(0);
    const created = JSON.parse(res.stdout).created as string[];
    for (const file of ["AGENTS.md", ...SKILLS, "index.html", "dropsite.json"])
      expect(created).toContain(file);

    const agents = await fs.readFile(path.join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("# my-agents on dropsite");
    expect(agents).toContain("http://my-agents.apps.localhost:8080/");
    expect(agents).not.toMatch(/\{\{/);
    for (const skill of SKILLS) {
      const text = await fs.readFile(path.join(dir, skill), "utf8");
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
      expect(front, skill).not.toBeNull();
      const name = /^name: (\S+)$/m.exec(front![1]!)?.[1];
      expect(name).toBe(skill.split("/")[2]);
      expect(front![1]).toMatch(/^description: .{20,}$/m);
      expect(agents).toContain(skill);
    }
    const index = await fs.readFile(path.join(dir, "index.html"), "utf8");
    expect(index).toContain('<script src="/_ds/sdk.js"></script>');
    expect(index).toContain("dropsite.auth.user()");
  });

  test("M2-CLI-015 init --force keeps existing agent files and reports them; --no-agents writes none", async () => {
    const dir = await folder(w, "keep", {
      "AGENTS.md": "# mine",
      ".claude/skills/dropsite-db/SKILL.md": "my db notes",
    });
    const res = await cli(w, ["init", "x-site", "--force"], { cwd: dir });
    expect(res.code).toBe(0);
    expect(await fs.readFile(path.join(dir, "AGENTS.md"), "utf8")).toBe(
      "# mine",
    );
    expect(
      await fs.readFile(
        path.join(dir, ".claude/skills/dropsite-db/SKILL.md"),
        "utf8",
      ),
    ).toBe("my db notes");
    expect(res.stderr).toContain("Kept AGENTS.md");
    expect(res.stderr).toContain("Kept .claude/skills/dropsite-db/SKILL.md");
    await fs.access(path.join(dir, ".claude/skills/dropsite-auth/SKILL.md"));

    const bare = await folder(w, "bare", {});
    const none = await cli(w, ["init", "bare-site", "--no-agents", "--json"], {
      cwd: bare,
    });
    expect(none.code).toBe(0);
    expect(JSON.parse(none.stdout).created).toEqual([
      "dropsite.json",
      "index.html",
    ]);
    await expect(fs.access(path.join(bare, "AGENTS.md"))).rejects.toThrow();
    await expect(fs.access(path.join(bare, ".claude"))).rejects.toThrow();
  });

  test("the agent files are not deployed", async () => {
    const dir = await folder(w, "dep", {});
    await cli(w, ["init", "dep-site", "--public"], { cwd: dir });
    expect((await cli(w, ["deploy"], { cwd: dir })).code).toBe(0);
    expect(w.storage.servedFile("dep-site", "index.html")).toBeDefined();
    expect(w.storage.servedFile("dep-site", "AGENTS.md")).toBeUndefined();
    expect(
      w.storage.servedFile("dep-site", ".claude/skills/dropsite-db/SKILL.md"),
    ).toBeUndefined();
  });
});
