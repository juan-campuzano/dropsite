import * as fs from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { cli, loggedIn, world, type World } from "./helpers.js";

async function folder(
  w: World,
  name: string,
  files: Record<string, string | Buffer>,
): Promise<string> {
  const dir = path.join(w.home, name);
  await fs.mkdir(dir, { recursive: true });
  for (const [p, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await fs.writeFile(path.join(dir, p), content);
  }
  return dir;
}
const served = (w: World, site: string, p: string) => {
  const bytes = w.storage.servedFile(site, p);
  return bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8");
};
const deployRequests = (w: World) =>
  w.requests.filter((r) => r.method === "POST" && r.url.endsWith("/deploys"));

describe("dropsite deploy", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await loggedIn(w);
  });

  test("M1-CLI-005 deploy prints exactly the URL and serves both files", async () => {
    const dir = await folder(w, "site", {
      "index.html": "<h1>cli</h1>",
      "css/site.css": "body{}",
    });
    const res = await cli(w, ["deploy", dir, "--site", "cli-site"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("http://cli-site.apps.localhost:8080/\n");
    expect(res.stderr).toContain("Uploading 2 of 2 files");
    expect(served(w, "cli-site", "index.html")).toBe("<h1>cli</h1>");
    expect(served(w, "cli-site", "css/site.css")).toBe("body{}");
  });

  test("M1-CLI-006 a second deploy with no changes uploads nothing", async () => {
    const dir = await folder(w, "site", {
      "index.html": "<h1>cli</h1>",
      "css/site.css": "body{}",
    });
    await cli(w, ["deploy", dir, "--site", "cli-site"]);
    const res = await cli(w, ["deploy", dir, "--site", "cli-site", "--json"]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(json).toMatchObject({
      site: "cli-site",
      url: "http://cli-site.apps.localhost:8080/",
      files: 2,
      uploaded: 0,
      bytesUploaded: 0,
    });
    expect(json.deployId).toMatch(/^dep_/);
  });

  test("M1-CLI-007 skipped files never reach the manifest; symbolic links are skipped with a warning", async () => {
    const dir = await folder(w, "site", {
      "index.html": "home",
      ".git/config": "[core]",
      "node_modules/x.js": "x",
      ".env": "SECRET=1",
      ".DS_Store": "junk",
      "Thumbs.db": "junk",
      "dropsite.json": '{"site":"cli-site"}',
      ".well-known/security.txt": "contact",
      "sub/.hidden": "h",
      "sub/page.html": "page",
    });
    await fs.symlink(path.join(dir, "index.html"), path.join(dir, "link.html"));
    let manifest: Array<{ path: string }> = [];
    const real = w.fetch;
    w.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST" && req.url.endsWith("/deploys")) {
        manifest = (
          (await req.clone().json()) as { files: Array<{ path: string }> }
        ).files;
      }
      return real(req);
    };
    const res = await cli(w, ["deploy", dir, "--site", "cli-site"]);
    expect(res.code).toBe(0);
    expect(manifest.map((f) => f.path).sort()).toEqual([
      ".well-known/security.txt",
      "index.html",
      "sub/page.html",
    ]);
    expect(res.stderr).toContain("symbolic link link.html");
  });

  test("M1-CLI-008 dropsite.json picks the site and the dir to deploy", async () => {
    const dir = await folder(w, "project", {
      "dropsite.json": '{"site": "conf-site", "dir": "dist"}',
      "dist/index.html": "built",
      "src/app.ts": "x",
    });
    const res = await cli(w, ["deploy"], { cwd: dir });
    expect(res.code).toBe(0);
    expect(served(w, "conf-site", "index.html")).toBe("built");
    expect(served(w, "conf-site", "src/app.ts")).toBeUndefined();
  });

  test("dropsite.json is found from a subfolder", async () => {
    const dir = await folder(w, "project", {
      "dropsite.json": '{"site": "up-site"}',
      "index.html": "root",
      "deep/x.txt": "x",
    });
    const res = await cli(w, ["deploy"], { cwd: path.join(dir, "deep") });
    expect(res.code).toBe(0);
    expect(served(w, "up-site", "index.html")).toBe("root");
  });

  test("M1-CLI-009 no --site and no dropsite.json exits 2 with no_site", async () => {
    const dir = await folder(w, "site", { "index.html": "x" });
    const res = await cli(w, ["deploy", dir, "--json"]);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout).error.code).toBe("no_site");
  });

  test("M1-CLI-010 another user's name exits 1 with site_name_taken", async () => {
    await w.registry.claimSite("bens-site", w.ben.id, {
      now: new Date(),
      maxSites: 20,
      visibility: "public",
    });
    const dir = await folder(w, "site", { "index.html": "x" });
    const res = await cli(w, ["deploy", dir, "--site", "bens-site", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("site_name_taken");
  });

  test("M1-CLI-011 a file over 10 MiB exits 1 with file_too_large naming it, before any deploy", async () => {
    const dir = await folder(w, "site", {
      "index.html": "x",
      "big.bin": Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    const res = await cli(w, ["deploy", dir, "--site", "big-site", "--json"]);
    expect(res.code).toBe(1);
    const error = JSON.parse(res.stdout).error;
    expect(error.code).toBe("file_too_large");
    expect(error.message).toContain("big.bin");
    expect(deployRequests(w)).toHaveLength(0);
    expect(await w.registry.getSite("big-site")).toBeNull();
  });

  test("M1-CLI-012 an empty folder exits 1 with nothing_to_deploy", async () => {
    const dir = await folder(w, "empty", {});
    const res = await cli(w, ["deploy", dir, "--site", "empty-site", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("nothing_to_deploy");
  });

  test("a missing folder exits 1 with folder_not_found", async () => {
    const res = await cli(w, [
      "deploy",
      path.join(w.home, "nope"),
      "--site",
      "x-site",
      "--json",
    ]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("folder_not_found");
  });

  test("M1-CLI-013 a folder without index.html deploys with a warning", async () => {
    const dir = await folder(w, "site", { "about.html": "about" });
    const res = await cli(w, ["deploy", dir, "--site", "no-index"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("no index.html");
  });

  test("an invalid site name exits 2", async () => {
    const dir = await folder(w, "site", { "index.html": "x" });
    const res = await cli(w, ["deploy", dir, "--site", "My_Site"]);
    expect(res.code).toBe(2);
  });

  test("a file whose path breaks the server's rules exits 2 naming it", async () => {
    const dir = await folder(w, "site", {
      "index.html": "x",
      "_ds/a.txt": "reserved",
    });
    const res = await cli(w, ["deploy", dir, "--site", "path-site", "--json"]);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout).error.message).toContain("_ds/a.txt");
  });

  test("M1-CLI-018 two 503 answers to create are retried and the deploy succeeds", async () => {
    const dir = await folder(w, "site", { "index.html": "x" });
    const real = w.fetch;
    let failures = 2;
    w.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (
        req.method === "POST" &&
        req.url.endsWith("/deploys") &&
        failures-- > 0
      ) {
        return new Response(
          JSON.stringify({
            error: { code: "service_unavailable", message: "busy" },
          }),
          { status: 503 },
        );
      }
      return real(req);
    };
    const res = await cli(w, ["deploy", dir, "--site", "retry-site"]);
    expect(res.code).toBe(0);
    expect(deployRequests(w).length).toBe(1);
  });

  test("M1-CLI-018 a 400 answer to create is not retried", async () => {
    const dir = await folder(w, "site", { "index.html": "x" });
    const real = w.fetch;
    let calls = 0;
    w.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST" && req.url.endsWith("/deploys")) {
        calls++;
        return new Response(
          JSON.stringify({
            error: { code: "invalid_request", message: "bad" },
          }),
          { status: 400 },
        );
      }
      return real(req);
    };
    const res = await cli(w, ["deploy", dir, "--site", "retry-site"]);
    expect(res.code).toBe(1);
    expect(calls).toBe(1);
  });

  test("M1-CLI-019 a file that changes after hashing fails with a message, and the live site is unchanged", async () => {
    const dir = await folder(w, "site", { "index.html": "version one" });
    expect((await cli(w, ["deploy", dir, "--site", "change-site"])).code).toBe(
      0,
    );
    await fs.writeFile(path.join(dir, "index.html"), "version two");
    const res = await cli(
      w,
      ["deploy", dir, "--site", "change-site", "--json"],
      {
        env: { DROPSITE_TEST_CHANGE_AFTER_HASH: "index.html" },
      },
    );
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.message).toContain(
      "run the deploy again",
    );
    expect(served(w, "change-site", "index.html")).toBe("version one");
  });

  /** Object storage's answer to a refused upload, instead of the API's. */
  const storageRefuses = (status: number, code: string) => {
    const real = w.fetch;
    w.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method !== "PUT") return real(req);
      await req.arrayBuffer();
      return new Response(`<Error><Code>${code}</Code></Error>`, {
        status,
        headers: { "content-type": "application/xml" },
      });
    };
  };

  test("M1-CLI-019 a changed file is reported whatever code the storage answers", async () => {
    const dir = await folder(w, "site", { "index.html": "version one" });
    storageRefuses(400, "BadDigest");
    const res = await cli(w, ["deploy", dir, "--site", "s3-site", "--json"], {
      env: { DROPSITE_TEST_CHANGE_AFTER_HASH: "index.html" },
    });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("file_changed");
  });

  test("a refused upload of an unchanged file keeps the storage's status", async () => {
    const dir = await folder(w, "site", { "index.html": "version one" });
    storageRefuses(403, "AccessDenied");
    const res = await cli(w, ["deploy", dir, "--site", "s3-site", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("http_403");
  });

  test("finalize recovers once from deploy_incomplete by uploading the missing blobs again", async () => {
    const dir = await folder(w, "site", { "index.html": "a", "b.txt": "b" });
    const real = w.fetch;
    let dropped = false;
    w.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "PUT" && !dropped) {
        dropped = true;
        await req.arrayBuffer();
        return new Response(null, { status: 204 }); // pretend; the blob never arrives
      }
      return real(req);
    };
    const res = await cli(w, ["deploy", dir, "--site", "recover-site"]);
    expect(res.code).toBe(0);
    expect(served(w, "recover-site", "index.html")).toBe("a");
    expect(served(w, "recover-site", "b.txt")).toBe("b");
  });

  test("uploads run in parallel, at most 8 at a time", async () => {
    const files: Record<string, string> = { "index.html": "home" };
    for (let i = 0; i < 30; i++) files[`f/${i}.txt`] = `file ${i}`;
    const dir = await folder(w, "site", files);
    const real = w.fetch;
    let active = 0;
    let peak = 0;
    w.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method !== "PUT") return real(req);
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await real(req);
      } finally {
        active--;
      }
    };
    expect((await cli(w, ["deploy", dir, "--site", "many-site"])).code).toBe(0);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  test("uploads carry no Authorization header", async () => {
    const dir = await folder(w, "site", { "index.html": "x" });
    await cli(w, ["deploy", dir, "--site", "noauth-site"]);
    const puts = w.requests.filter((r) => r.method === "PUT");
    expect(puts.length).toBe(1);
    expect(puts[0]!.headers.get("authorization")).toBeNull();
  });
});

describe("dropsite init", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await loggedIn(w);
  });

  test("M1-CLI-014 init in an empty folder writes dropsite.json and index.html and claims the name", async () => {
    const dir = await folder(w, "new", {});
    const res = await cli(w, ["init", "new-site"], { cwd: dir });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("http://new-site.apps.localhost:8080/\n");
    expect(res.stderr).toContain("dropsite deploy");
    expect(
      JSON.parse(await fs.readFile(path.join(dir, "dropsite.json"), "utf8")),
    ).toEqual({ site: "new-site" });
    expect(await fs.readFile(path.join(dir, "index.html"), "utf8")).toContain(
      "<title>new-site</title>",
    );
    expect((await w.registry.getSite("new-site"))!.ownerId).toBe(w.ana.id);
  });

  test("init --json lists the created files", async () => {
    const dir = await folder(w, "new", {});
    const res = await cli(w, ["init", "json-site", "--json"], { cwd: dir });
    const json = JSON.parse(res.stdout) as {
      site: { name: string };
      created: string[];
    };
    expect(json.site.name).toBe("json-site");
    expect(json.created).toEqual([
      "dropsite.json",
      "index.html",
      "AGENTS.md",
      ".claude/skills/dropsite-deploy/SKILL.md",
      ".claude/skills/dropsite-db/SKILL.md",
      ".claude/skills/dropsite-files/SKILL.md",
      ".claude/skills/dropsite-auth/SKILL.md",
      ".claude/skills/dropsite-ai/SKILL.md",
      ".claude/skills/dropsite-realtime/SKILL.md",
    ]);
  });

  test("M4-CLI-002 init writes the dropsite-ai and dropsite-realtime skills", async () => {
    const dir = await folder(w, "skills", {});
    const res = await cli(w, ["init", "skill-site"], { cwd: dir });
    expect(res.code, res.stderr).toBe(0);
    for (const name of ["dropsite-ai", "dropsite-realtime"]) {
      const skill = await fs.readFile(
        path.join(dir, ".claude/skills", name, "SKILL.md"),
        "utf8",
      );
      expect(skill).toContain(`name: ${name}`);
    }
  });

  test("M1-CLI-015 init never overwrites an existing index.html", async () => {
    const dir = await folder(w, "has-index", { "index.html": "mine" });
    expect((await cli(w, ["init", "keep-site"], { cwd: dir })).code).toBe(0);
    expect(await fs.readFile(path.join(dir, "index.html"), "utf8")).toBe(
      "mine",
    );
  });

  test("M1-CLI-016 init with another name than dropsite.json needs --force and changes nothing without it", async () => {
    const dir = await folder(w, "proj", {
      "dropsite.json": '{"site": "a-site"}',
    });
    const res = await cli(w, ["init", "b-site"], { cwd: dir });
    expect(res.code).toBe(2);
    expect(await fs.readFile(path.join(dir, "dropsite.json"), "utf8")).toBe(
      '{"site": "a-site"}',
    );
    expect(await w.registry.getSite("b-site")).toBeNull();
    await expect(fs.access(path.join(dir, "index.html"))).rejects.toThrow();

    expect(
      (await cli(w, ["init", "b-site", "--force"], { cwd: dir })).code,
    ).toBe(0);
    expect(
      JSON.parse(await fs.readFile(path.join(dir, "dropsite.json"), "utf8"))
        .site,
    ).toBe("b-site");
  });

  test("init without a name needs a terminal; on one it offers the folder name", async () => {
    const dir = await folder(w, "My Cool_Site", {});
    expect((await cli(w, ["init"], { cwd: dir })).code).toBe(2);
    const res = await cli(w, ["init"], { cwd: dir, tty: true, answers: [""] });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("(my-cool-site)");
    expect(
      JSON.parse(await fs.readFile(path.join(dir, "dropsite.json"), "utf8"))
        .site,
    ).toBe("my-cool-site");
  });

  test("init with a taken name exits 1 with the API's error", async () => {
    await w.registry.claimSite("bens-site", w.ben.id, {
      now: new Date(),
      maxSites: 20,
      visibility: "public",
    });
    const dir = await folder(w, "x", {});
    const res = await cli(w, ["init", "bens-site", "--json"], { cwd: dir });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error.code).toBe("site_name_taken");
    await expect(fs.access(path.join(dir, "dropsite.json"))).rejects.toThrow();
  });
});
