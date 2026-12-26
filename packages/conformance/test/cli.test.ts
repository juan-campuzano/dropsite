import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { beforeAll, expect, test } from "vitest";
import { newUser, uniqueName, type TestUser } from "../src/admin.js";
import { api } from "../src/api.js";
import { config, siteUrl } from "../src/config.js";
import { claim, PUBLIC } from "../src/deploy.js";
import { dropsite, freshHome, loginArgs } from "../src/cli.js";
import { edgeGet } from "../src/edge.js";
import { describeProfile } from "../src/profiles.js";

function folder(
  home: string,
  name: string,
  files: Record<string, string | Buffer>,
): string {
  const dir = path.join(home, name);
  mkdirSync(dir, { recursive: true });
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  return dir;
}

describeProfile("default", "CLI (built binary)", () => {
  let ana: TestUser;
  let ben: TestUser;
  let home: string;

  beforeAll(() => {
    if (!existsSync(config.cli))
      throw new Error(
        `Build the CLI first: pnpm --filter dropsite build (${config.cli})`,
      );
    ana = newUser("Ana");
    ben = newUser("Ben");
    home = freshHome();
    expect(dropsite(home, loginArgs(), { stdin: `${ana.token}\n` }).code).toBe(
      0,
    );
  });

  test("M1-CLI-001 login --with-token writes the config with mode 0600", () => {
    const h = freshHome();
    const res = dropsite(h, loginArgs(), { stdin: ana.token });
    expect(res.code).toBe(0);
    const file = path.join(h, "config", "dropsite", "config.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      apiUrl: config.apiUrl,
      token: ana.token,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("M1-CLI-002 an invalid token exits 3 and writes no config", () => {
    const h = freshHome();
    expect(
      dropsite(h, loginArgs(), { stdin: `ds_pat_${"Z".repeat(43)}` }).code,
    ).toBe(3);
    expect(existsSync(path.join(h, "config", "dropsite", "config.json"))).toBe(
      false,
    );
  });

  test("M1-CLI-003 ls with no token exits 3 and explains how to log in", () => {
    const res = dropsite(freshHome(), ["ls"]);
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("dropsite login");
  });

  test("M1-CLI-004 DROPSITE_TOKEN wins over the stored token", async () => {
    const bens = uniqueName("bens");
    await claim(ben, bens);
    const res = dropsite(home, ["ls", "--json"], {
      env: { DROPSITE_TOKEN: ben.token },
    });
    expect(
      JSON.parse(res.stdout).sites.map((s: { name: string }) => s.name),
    ).toEqual([bens]);
  });

  test("M1-CLI-005 and M1-CLI-006 deploy prints the URL; a redeploy uploads nothing", async () => {
    const site = uniqueName("cli");
    // Served below without a session: claim it public first (milestone 2).
    await claim(ana, site, PUBLIC);
    const dir = folder(home, site, {
      "index.html": "<h1>cli</h1>",
      "css/site.css": "body{}",
    });
    const res = dropsite(home, ["deploy", dir, "--site", site]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toBe(`${siteUrl(site)}\n`);
    expect((await edgeGet(site, "/")).text).toBe("<h1>cli</h1>");
    expect((await edgeGet(site, "/css/site.css")).text).toBe("body{}");
    const again = dropsite(home, ["deploy", dir, "--site", site, "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout).uploaded).toBe(0);
  });

  test("M1-CLI-007 skipped files never reach the site; symbolic links are skipped with a warning", async () => {
    const site = uniqueName("skip");
    // Served below without a session: claim it public first (milestone 2).
    await claim(ana, site, PUBLIC);
    const dir = folder(home, site, {
      "index.html": "home",
      ".git/config": "x",
      "node_modules/x.js": "x",
      ".env": "SECRET=1",
      ".DS_Store": "x",
      "dropsite.json": `{"site":"${site}"}`,
      ".well-known/security.txt": "contact",
    });
    symlinkSync(path.join(dir, "index.html"), path.join(dir, "link.html"));
    const res = dropsite(home, ["deploy", dir, "--site", site]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("symbolic link link.html");
    const deploys = await api("GET", `/sites/${site}/deploys`, {
      token: ana.token,
    });
    expect(deploys.body.deploys[0].fileCount).toBe(2);
    expect((await edgeGet(site, "/.well-known/security.txt")).text).toBe(
      "contact",
    );
    expect((await edgeGet(site, "/.env")).status).toBe(404);
  });

  test("M1-CLI-008 dropsite.json picks the site and dir", async () => {
    const site = uniqueName("conf");
    // Served below without a session: claim it public first (milestone 2).
    await claim(ana, site, PUBLIC);
    const dir = folder(home, `${site}-proj`, {
      "dropsite.json": JSON.stringify({ site, dir: "dist" }),
      "dist/index.html": "built",
    });
    expect(dropsite(home, ["deploy"], { cwd: dir }).code).toBe(0);
    expect((await edgeGet(site, "/")).text).toBe("built");
  });

  test("M1-CLI-009 no --site and no dropsite.json exits 2 with no_site", () => {
    const dir = folder(home, uniqueName("nosite"), { "index.html": "x" });
    const res = dropsite(home, ["deploy", dir, "--json"]);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout).error.code).toBe("no_site");
  });

  test("M1-CLI-010 another user's name exits 1 with site_name_taken", async () => {
    const bens = uniqueName("bens");
    await claim(ben, bens);
    const dir = folder(home, uniqueName("taken"), { "index.html": "x" });
    const res = dropsite(home, ["deploy", dir, "--site", bens, "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("site_name_taken");
  });

  test("M1-CLI-011 a 10,485,761-byte file exits 1 with file_too_large and creates no deploy", async () => {
    const site = uniqueName("big");
    const dir = folder(home, site, {
      "index.html": "x",
      "big.bin": Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    const res = dropsite(home, ["deploy", dir, "--site", site, "--json"]);
    expect(res.code).toBe(1);
    const error = JSON.parse(res.stdout).error;
    expect(error.code).toBe("file_too_large");
    expect(error.message).toContain("big.bin");
    expect(
      (await api("GET", `/sites/${site}`, { token: ana.token })).status,
    ).toBe(404);
  });

  test("M1-CLI-012 an empty folder exits 1 with nothing_to_deploy", () => {
    const dir = folder(home, uniqueName("empty"), {});
    const res = dropsite(home, [
      "deploy",
      dir,
      "--site",
      uniqueName("e"),
      "--json",
    ]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("nothing_to_deploy");
  });

  test("M1-CLI-013 a folder without index.html deploys with a warning", () => {
    const site = uniqueName("noidx");
    const dir = folder(home, site, { "about.html": "a" });
    const res = dropsite(home, ["deploy", dir, "--site", site]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("index.html");
  });

  test("M1-CLI-014 and M1-CLI-015 init claims the name, writes dropsite.json and keeps index.html", async () => {
    const site = uniqueName("init");
    const empty = folder(home, site, {});
    const res = dropsite(home, ["init", site], { cwd: empty });
    expect(res.code).toBe(0);
    expect(
      JSON.parse(readFileSync(path.join(empty, "dropsite.json"), "utf8")),
    ).toEqual({ site });
    expect(existsSync(path.join(empty, "index.html"))).toBe(true);
    expect(
      (await api("GET", `/sites/${site}`, { token: ana.token })).status,
    ).toBe(200);

    const site2 = uniqueName("keep");
    const withIndex = folder(home, site2, { "index.html": "mine" });
    expect(dropsite(home, ["init", site2], { cwd: withIndex }).code).toBe(0);
    expect(readFileSync(path.join(withIndex, "index.html"), "utf8")).toBe(
      "mine",
    );
  });

  test("M1-CLI-016 init with another name than dropsite.json exits 2 and changes nothing", async () => {
    const a = uniqueName("a");
    const b = uniqueName("b");
    const dir = folder(home, `${b}-proj`, {
      "dropsite.json": JSON.stringify({ site: a }),
    });
    expect(dropsite(home, ["init", b], { cwd: dir }).code).toBe(2);
    expect(
      JSON.parse(readFileSync(path.join(dir, "dropsite.json"), "utf8")).site,
    ).toBe(a);
    expect((await api("GET", `/sites/${b}`, { token: ana.token })).status).toBe(
      404,
    );
  });

  test("M1-CLI-017 rm needs --yes without a terminal; with --yes it deletes", async () => {
    const site = uniqueName("rm");
    await claim(ana, site);
    expect(dropsite(home, ["rm", site]).code).toBe(2);
    expect(
      (await api("GET", `/sites/${site}`, { token: ana.token })).status,
    ).toBe(200);
    expect(dropsite(home, ["rm", site, "--yes"]).code).toBe(0);
    expect(
      (await api("GET", `/sites/${site}`, { token: ana.token })).status,
    ).toBe(404);
  });

  test("M1-CLI-019 a file changed after hashing fails with a message and the site is unchanged", async () => {
    const site = uniqueName("chg");
    // Served below without a session: claim it public first (milestone 2).
    await claim(ana, site, PUBLIC);
    const dir = folder(home, site, { "index.html": "one" });
    expect(dropsite(home, ["deploy", dir, "--site", site]).code).toBe(0);
    writeFileSync(path.join(dir, "index.html"), "two");
    const res = dropsite(home, ["deploy", dir, "--site", site, "--json"], {
      env: { DROPSITE_TEST_CHANGE_AFTER_HASH: "index.html" },
    });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.message).toContain(
      "run the deploy again",
    );
    expect((await edgeGet(site, "/")).text).toBe("one");
  });

  test("M1-CLI-020 a failing --json command prints one JSON object with error.code and message", () => {
    for (const args of [
      ["ls", "--json"],
      ["rm", "--json"],
      ["nope", "--json"],
    ]) {
      const res = dropsite(freshHome(), args);
      const lines = res.stdout.trim().split("\n");
      expect(lines).toHaveLength(1);
      const body = JSON.parse(lines[0]!);
      expect(Object.keys(body)).toEqual(["error"]);
      expect(body.error.code).toBeTruthy();
      expect(body.error.message).toBeTruthy();
    }
  });

  test("M1-CLI-021 login prints no token", () => {
    const res = dropsite(freshHome(), loginArgs(), { stdin: ana.token });
    expect(res.stdout + res.stderr).not.toContain(ana.token);
  });

  test("M1-CLI-022 an unknown command or flag exits 2 with usage on stderr", () => {
    for (const args of [["frobnicate"], ["ls", "--bogus"]]) {
      const res = dropsite(home, args);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("Usage: dropsite");
    }
  });
});
