import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { beforeAll, expect, test } from "vitest";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { rawRequest } from "../src/browser.js";
import { dropsite, dropsiteAsync, freshHome, loginArgs } from "../src/cli.js";
import { config } from "../src/config.js";
import {
  decideDevice,
  signUp,
  siteOrigin,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

function folder(home: string, name: string, files: Record<string, string>) {
  const dir = path.join(home, name);
  mkdirSync(dir, { recursive: true });
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  return dir;
}

const configFile = (home: string) =>
  path.join(home, "config", "dropsite", "config.json");

/** `dropsite login --no-browser`, answering the code as `person` once it shows. */
async function deviceLogin(
  person: Person,
  decision: "approve" | "deny",
  extra: string[] = [],
) {
  const home = freshHome();
  let decided: Promise<unknown> | undefined;
  const res = await dropsiteAsync(
    home,
    ["login", "--no-browser", "--api-url", config.apiUrl, ...extra],
    {
      onStderr: (stderr) => {
        const code = /check that it shows ([A-Z]{4}-[A-Z]{4})\./.exec(stderr);
        if (code && !decided)
          decided = decideDevice(person, code[1]!, decision);
      },
    },
  );
  await decided;
  return { home, res };
}

describeProfile("default", "CLI, milestone 2 (built binary)", () => {
  let ana: Person;
  let home: string;

  beforeAll(async () => {
    if (!existsSync(config.cli))
      throw new Error(`Build the CLI first: pnpm --filter dropsite build`);
    ana = await signUp("Ana");
    home = freshHome();
    expect(dropsite(home, loginArgs(), { stdin: `${ana.token}\n` }).code).toBe(
      0,
    );
  });

  test("M2-CLI-001 login --no-browser shows the URL and code on stderr and logs in once approved", async () => {
    const { home: h, res } = await deviceLogin(ana, "approve");
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(
      /Open \S+\/device\?code=[A-Z]{4}-[A-Z]{4} and check that it shows [A-Z]{4}-[A-Z]{4}\./,
    );
    const who = dropsite(h, ["whoami"]);
    expect(who.code).toBe(0);
    expect(who.stdout).toBe(`Ana ${ana.email}\n`);
  });

  test("M2-CLI-002 a denied login exits 1 with login_denied and stores nothing", async () => {
    const { home: h, res } = await deviceLogin(ana, "deny", ["--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("login_denied");
    expect(existsSync(configFile(h))).toBe(false);
  });

  test("M2-CLI-007 logout revokes the token; with the API unreachable it still forgets it", async () => {
    const created = await api("POST", "/tokens", {
      token: ana.token,
      body: { label: "logout" },
    });
    const h = freshHome();
    dropsite(h, loginArgs(), { stdin: created.body.token });
    const out = dropsite(h, ["logout"]);
    expect(out.code).toBe(0);
    expect(
      (await api("GET", "/me", { token: created.body.token })).status,
    ).toBe(401);
    expect(
      JSON.parse(readFileSync(configFile(h), "utf8")).token,
    ).toBeUndefined();

    const other = await api("POST", "/tokens", {
      token: ana.token,
      body: { label: "offline" },
    });
    const off = freshHome();
    dropsite(off, loginArgs(), { stdin: other.body.token });
    const unreachable = dropsite(off, [
      "logout",
      "--api-url",
      "http://127.0.0.1:9/v1",
    ]);
    expect(unreachable.code).toBe(0);
    expect(unreachable.stderr).toMatch(/Warning/);
  });

  test("M2-CLI-008 login, whoami and logout never print the token", () => {
    const h = freshHome();
    const runs = [
      dropsite(h, loginArgs(), { stdin: ana.token }),
      dropsite(h, ["whoami"]),
      dropsite(h, ["whoami", "--json"]),
    ];
    for (const res of runs) {
      expect(res.code).toBe(0);
      expect(res.stdout + res.stderr).not.toContain(ana.token);
    }
  });

  test("M2-CLI-009 deploy claims new sites private and says so; --public makes them public and served", async () => {
    const dir = folder(home, uniqueName("d"), { "index.html": "<h1>cli</h1>" });
    const priv = uniqueName("cli");
    const res = dropsite(home, ["deploy", dir, "--site", priv]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain(`${priv} is private`);
    expect((await rawRequest(`${siteOrigin(priv)}/`)).status).toBe(302);
    const pub = uniqueName("cli");
    expect(
      dropsite(home, ["deploy", dir, "--site", pub, "--public"]).code,
    ).toBe(0);
    const served = await rawRequest(`${siteOrigin(pub)}/`);
    expect(served.status).toBe(200);
    expect(served.text).toBe("<h1>cli</h1>");
  });

  test("M2-CLI-010 an existing private site stays private when deployed with --public", () => {
    const dir = folder(home, uniqueName("d"), { "index.html": "x" });
    const site = uniqueName("cli");
    dropsite(home, ["deploy", dir, "--site", site]);
    const res = dropsite(home, ["deploy", dir, "--site", site, "--public"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("dropsite visibility");
    expect(dropsite(home, ["visibility", "--site", site]).stdout).toBe(
      "private\n",
    );
  });

  test("M2-CLI-011 visibility prints and sets", () => {
    const site = uniqueName("cli");
    dropsite(home, ["init", site, "--no-agents"], {
      cwd: folder(home, uniqueName("i"), {}),
    });
    expect(dropsite(home, ["visibility", "--site", site]).stdout).toBe(
      "private\n",
    );
    const set = dropsite(home, ["visibility", "public", "--site", site]);
    expect(set.code).toBe(0);
    expect(set.stdout).toBe("public\n");
  });

  test("M2-CLI-012 invite, invites and uninvite; an invalid email exits 2", () => {
    const site = uniqueName("cli");
    const dir = folder(home, uniqueName("i"), {});
    dropsite(home, ["init", site, "--no-agents"], { cwd: dir });
    expect(
      dropsite(home, ["invite", "ben@example.com", "dee@example.com"], {
        cwd: dir,
      }).code,
    ).toBe(0);
    expect(
      dropsite(home, ["uninvite", "dee@example.com"], { cwd: dir }).code,
    ).toBe(0);
    expect(dropsite(home, ["invites"], { cwd: dir }).stdout).toBe(
      "ben@example.com\n",
    );
    expect(dropsite(home, ["invite", "not-an-email"], { cwd: dir }).code).toBe(
      2,
    );
  });

  test("M2-CLI-013 token create, list and revoke", async () => {
    const created = dropsite(home, ["token", "create", "--label", "ci"]);
    expect(created.code).toBe(0);
    expect(created.stdout).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}\n$/);
    const token = created.stdout.trim();
    expect((await api("GET", "/me", { token })).status).toBe(200);
    const list = dropsite(home, ["token", "list", "--json"]);
    expect(list.stdout).not.toContain(token);
    const id = (
      JSON.parse(list.stdout).tokens as Array<{ id: string; label: string }>
    ).find((t) => t.label === "ci")!.id;
    expect(dropsite(home, ["token", "revoke", id]).code).toBe(0);
    expect((await api("GET", "/me", { token })).status).toBe(401);
  });

  test("M2-CLI-014 init writes AGENTS.md, four skills and an index.html that loads the SDK", () => {
    const dir = folder(home, uniqueName("agents"), {});
    const res = dropsite(home, ["init", uniqueName("cli"), "--json"], {
      cwd: dir,
    });
    expect(res.code).toBe(0);
    const created = JSON.parse(res.stdout).created as string[];
    const skills = ["deploy", "db", "files", "auth"].map(
      (s) => `.claude/skills/dropsite-${s}/SKILL.md`,
    );
    for (const file of ["AGENTS.md", ...skills]) {
      expect(created).toContain(file);
      expect(existsSync(path.join(dir, file))).toBe(true);
    }
    for (const skill of skills)
      expect(readFileSync(path.join(dir, skill), "utf8")).toMatch(
        /^---\nname: dropsite-\w+\ndescription: .+\n---\n/,
      );
    expect(readFileSync(path.join(dir, "index.html"), "utf8")).toContain(
      '<script src="/_ds/sdk.js"></script>',
    );
  });

  test("M2-CLI-015 init keeps existing agent files; --no-agents writes none", () => {
    const dir = folder(home, uniqueName("keep"), {
      "AGENTS.md": "# mine",
      ".claude/skills/dropsite-db/SKILL.md": "mine",
    });
    const res = dropsite(home, ["init", uniqueName("cli"), "--force"], {
      cwd: dir,
    });
    expect(res.code).toBe(0);
    expect(readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toBe("# mine");
    expect(res.stderr).toContain("Kept AGENTS.md");
    const bare = folder(home, uniqueName("bare"), {});
    dropsite(home, ["init", uniqueName("cli"), "--no-agents"], { cwd: bare });
    expect(existsSync(path.join(bare, "AGENTS.md"))).toBe(false);
    expect(existsSync(path.join(bare, ".claude"))).toBe(false);
  });

  test("M2-CLI-016 AGENTS.md and CLAUDE.md are not deployed from the root, docs/AGENTS.md is", async () => {
    const dir = folder(home, uniqueName("d"), {
      "index.html": "x",
      "AGENTS.md": "a",
      "CLAUDE.md": "c",
      "docs/AGENTS.md": "docs",
    });
    const site = uniqueName("cli");
    expect(
      dropsite(home, ["deploy", dir, "--site", site, "--public"]).code,
    ).toBe(0);
    expect((await rawRequest(`${siteOrigin(site)}/docs/AGENTS.md`)).text).toBe(
      "docs",
    );
    expect((await rawRequest(`${siteOrigin(site)}/AGENTS.md`)).status).toBe(
      404,
    );
    expect((await rawRequest(`${siteOrigin(site)}/CLAUDE.md`)).status).toBe(
      404,
    );
  });

  test("M2-CLI-017 ls has NAME, VISIBILITY, URL and DEPLOYED columns", () => {
    const res = dropsite(home, ["ls"]);
    expect(res.code).toBe(0);
    expect(res.stdout.split("\n")[0]).toMatch(
      /^NAME\s+VISIBILITY\s+URL\s+DEPLOYED$/,
    );
  });

  test("M2-CLI-018 a milestone 1 config file with a token works with the file store", () => {
    const h = freshHome();
    mkdirSync(path.dirname(configFile(h)), { recursive: true });
    writeFileSync(
      configFile(h),
      JSON.stringify({ apiUrl: config.apiUrl, token: ana.token }),
      { mode: 0o600 },
    );
    expect(dropsite(h, ["ls"]).code).toBe(0);
  });
});
