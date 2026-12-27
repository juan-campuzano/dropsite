/** App sign-in and zip deploys (spec/milestone-4/app.md). */
import { createHash, randomBytes } from "node:crypto";
import { beforeAll, expect, test } from "vitest";
import { zip, type ZipEntry } from "@dropsite/server/testing/zip";
import { uniqueName } from "../src/admin.js";
import { api, upload } from "../src/api.js";
import { apiOrigin, formFields, rawRequest } from "../src/browser.js";
import { config, onAws, siteUrl } from "../src/config.js";
import { deploySite, PUBLIC } from "../src/deploy.js";
import { signUp, type Person } from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

const REDIRECT = "dropsite://auth";

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
};

const authorizeUrl = (challenge: string, more: Record<string, string> = {}) =>
  `${apiOrigin}/authorize/app?${new URLSearchParams({
    redirect_uri: REDIRECT,
    state: "st4te",
    code_challenge: challenge,
    code_challenge_method: "S256",
    client_name: "Ana phone",
    ...more,
  })}`;

/** Opens the approval page as `person` and answers it; where it sends them. */
async function decide(
  person: Person,
  challenge: string,
  decision: "approve" | "deny",
): Promise<URL> {
  const shown = await person.browser.go(authorizeUrl(challenge));
  expect(shown.last.status, shown.last.text.slice(0, 300)).toBe(200);
  expect(shown.last.text).toContain("Ana phone");
  const posted = await person.browser.postForm(
    "/authorize/app",
    formFields(shown.last.text, `value="${decision}"`),
    { follow: false },
  );
  expect(posted.first.status).toBe(302);
  return new URL(String(posted.first.headers.location));
}

const exchange = (code: string, codeVerifier: string) =>
  api("POST", "/auth/app/token", { body: { code, codeVerifier } });

/** Creates an archive deploy of `entries` and uploads the zip. */
async function uploadArchive(
  token: string,
  site: string,
  bytes: Buffer,
): Promise<string> {
  const created = await api("POST", `/sites/${site}/deploys/archive`, {
    token,
    body: {
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(created.body.fileCount).toBe(0);
  expect((await upload(created.body.upload, bytes)).status).toBeLessThan(300);
  return created.body.id as string;
}

const finish = (token: string, site: string, id: string) =>
  api("POST", `/sites/${site}/deploys/${id}/finalize`, { token });

const page = (site: string, path = "") => rawRequest(`${siteUrl(site)}${path}`);

const entries = (text: string): ZipEntry[] => [
  { name: "index.html", content: text },
];

describeProfile("default", "app sign-in and zip deploys", () => {
  let ana: Person;

  beforeAll(async () => {
    ana = await signUp("Ana");
  });

  test("M4-APPAUTH-001 an approved request gives an app token that manages sites", async () => {
    const { verifier, challenge } = pkce();
    const back = await decide(ana, challenge, "approve");
    expect(`${back.protocol}//${back.host}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st4te");
    const res = await exchange(back.searchParams.get("code")!, verifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.token).toMatch(/^ds_app_/);
    expect(res.body.user.id).toBe(ana.id);
    const sites = await api("GET", "/sites", { token: res.body.token });
    expect(sites.status).toBe(200);
    const tokens = await api("GET", "/tokens", { token: res.body.token });
    expect(
      tokens.body.tokens.find((t: any) => t.id === res.body.tokenId),
    ).toMatchObject({ kind: "app", label: "Ana phone" });
  });

  test("M4-APPAUTH-002 another redirect_uri or method shows an error and goes nowhere", async () => {
    const { challenge } = pkce();
    const changes: Record<string, string>[] = [
      { redirect_uri: "dropsite://auth/x" },
      { redirect_uri: "https://evil.example/" },
      { code_challenge_method: "plain" },
    ];
    for (const more of changes) {
      const res = await ana.browser.request(authorizeUrl(challenge, more));
      expect(res.status, JSON.stringify(more)).toBe(400);
      expect(res.headers.location).toBeUndefined();
    }
  });

  test("M4-APPAUTH-003 a wrong verifier, or a used code, is invalid_grant", async () => {
    const { verifier, challenge } = pkce();
    const code = (await decide(ana, challenge, "approve")).searchParams.get(
      "code",
    )!;
    const wrong = await exchange(code, pkce().verifier);
    expect([wrong.status, wrong.body.error.code]).toEqual([
      400,
      "invalid_grant",
    ]);
    // The wrong try used the code up.
    const again = await exchange(code, verifier);
    expect([again.status, again.body.error.code]).toEqual([
      400,
      "invalid_grant",
    ]);
  });

  test("M4-APPAUTH-004 Deny sends access_denied and no code", async () => {
    const back = await decide(ana, pkce().challenge, "deny");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("st4te");
    expect(back.searchParams.get("code")).toBeNull();
  });

  test("M4-APPAUTH-005 a revoked app token answers 401", async () => {
    const { verifier, challenge } = pkce();
    const back = await decide(ana, challenge, "approve");
    const { body } = await exchange(back.searchParams.get("code")!, verifier);
    const revoked = await api("DELETE", "/tokens/current", {
      token: body.token,
    });
    expect(revoked.status).toBe(204);
    expect((await api("GET", "/me", { token: body.token })).status).toBe(401);
  });

  test("M4-ZIP-001 a zip of a folder is served at the root, without dot files and __MACOSX", async () => {
    const site = uniqueName("zip");
    await deploySite(ana, site, { "index.html": "old" }, PUBLIC);
    const bytes = zip([
      { name: "folder/index.html", content: "from a zip" },
      { name: "folder/img/a.txt", content: "a" },
      { name: "folder/.env", content: "SECRET=1" },
      { name: "__MACOSX/folder/._index.html", content: "x" },
    ]);
    const id = await uploadArchive(ana.token, site, bytes);
    const done = await finish(ana.token, site, id);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ fileCount: 2, status: "finalized" });
    expect((await page(site)).text).toBe("from a zip");
    expect((await page(site, "img/a.txt")).text).toBe("a");
    for (const path of [".env", "__MACOSX/folder/._index.html"])
      expect((await page(site, path)).status, path).toBe(404);
  });

  test("M4-ZIP-002 unsafe paths and symbolic links are refused, and the live site stays", async () => {
    const site = uniqueName("zip");
    await deploySite(ana, site, { "index.html": "live" }, PUBLIC);
    for (const [entry, code] of [
      [{ name: "../evil", content: "x" }, "invalid_path"],
      [{ name: "/evil", content: "x" }, "invalid_path"],
      [{ name: "_ds/evil", content: "x" }, "invalid_path"],
      [{ name: "link", content: "/etc", mode: 0o120777 }, "invalid_archive"],
    ] as const) {
      const id = await uploadArchive(
        ana.token,
        site,
        zip([...entries("new"), entry]),
      );
      const done = await finish(ana.token, site, id);
      expect([done.status, done.body.error.code]).toEqual([400, code]);
      const deploy = await api("GET", `/sites/${site}/deploys/${id}`, {
        token: ana.token,
      });
      expect(deploy.body.status).toBe("pending");
    }
    expect((await page(site)).text).toBe("live");
  });

  test("M4-ZIP-003 an archive that unpacks past a limit while claiming less stops with 413", async () => {
    const site = uniqueName("zip");
    await deploySite(ana, site, { "index.html": "live" }, PUBLIC);
    const bomb = {
      name: "big.bin",
      content: Buffer.alloc(11 * 1024 * 1024),
      claimedSize: 10,
    };
    const id = await uploadArchive(ana.token, site, zip([bomb]));
    const done = await finish(ana.token, site, id);
    expect([done.status, done.body.error.code]).toEqual([
      413,
      "file_too_large",
    ]);
    expect((await page(site)).text).toBe("live");
  });

  test("M4-ZIP-004 what is not a zip, or is encrypted, is invalid_archive", async () => {
    const site = uniqueName("zip");
    await deploySite(ana, site, { "index.html": "live" }, PUBLIC);
    for (const bytes of [
      Buffer.from("this is not a zip file, only some text"),
      zip([{ name: "a", content: "x", flags: 1 }]),
    ]) {
      const id = await uploadArchive(ana.token, site, bytes);
      const done = await finish(ana.token, site, id);
      expect([done.status, done.body.error.code]).toEqual([
        400,
        "invalid_archive",
      ]);
    }
  });

  test("M4-ZIP-005 someone else gets 404, and finalizing twice makes it live once", async () => {
    const site = uniqueName("zip");
    await deploySite(ana, site, { "index.html": "live" }, PUBLIC);
    const ben = await signUp("Ben");
    const other = await api("POST", `/sites/${site}/deploys/archive`, {
      token: ben.token,
      body: { size: 1, sha256: "0".repeat(64) },
    });
    expect(other.status).toBe(404);
    const id = await uploadArchive(ana.token, site, zip(entries("once")));
    expect((await finish(ben.token, site, id)).status).toBe(404);
    const [first, second] = await Promise.all([
      finish(ana.token, site, id),
      finish(ana.token, site, id),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body.finalizedAt).toBe(second.body.finalizedAt);
    expect((await page(site)).text).toBe("once");
  });

  test.runIf(onAws)(
    "M4-ZIP-006 2,000 files in about 50 MiB finalize on AWS",
    async () => {
      expect(config.profile).toBe("default");
      const site = uniqueName("zip");
      await deploySite(ana, site, { "index.html": "live" }, PUBLIC);
      const bytes = zip(
        Array.from({ length: 2000 }, (_, i) => ({
          name: `f/${i}.bin`,
          // Random, so that the archive is as large as its files.
          content: randomBytes(26_000),
          stored: true,
        })),
      );
      const id = await uploadArchive(ana.token, site, bytes);
      const done = await finish(ana.token, site, id);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.fileCount).toBe(2000);
    },
    300_000,
  );
});
