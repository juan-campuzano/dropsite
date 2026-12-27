import { expect, test } from "vitest";
import { newUser, uniqueName, type TestUser } from "../src/admin.js";
import { api, upload, UPLOADED } from "../src/api.js";
import { either, onAws } from "../src/config.js";
import {
  claim,
  createAndUpload,
  createDeploy,
  deploySite,
  entry,
  finalize,
  sha,
  PUBLIC,
} from "../src/deploy.js";
import { edgeGet } from "../src/edge.js";
import { describeProfile } from "../src/profiles.js";

const MiB = 1024 * 1024;

async function freshSite(): Promise<{ ana: TestUser; site: string }> {
  const ana = newUser("Ana");
  const site = uniqueName("pu");
  expect((await claim(ana, site, PUBLIC)).status).toBe(201);
  return { ana, site };
}

describeProfile("default", "paths", () => {
  test("M1-PATH-001 invalid paths answer 400 invalid_path with the reason", async () => {
    const { ana, site } = await freshSite();
    const cases: Array<[string, string]> = [
      ["/index.html", "absolute"],
      ["a//b", "empty_segment"],
      ["a/", "empty_segment"],
      ["./a", "dot_segment"],
      ["a/./b", "dot_segment"],
      ["../a", "dot_segment"],
      ["a/../b", "dot_segment"],
      ["a\\b", "backslash"],
      ["a\u0000b", "control_character"],
      ["a\u001fb", "control_character"],
      ["a\u007fb", "control_character"],
      [`${"a/".repeat(512)}b`, "too_long"],
      ["x".repeat(256), "segment_too_long"],
      ["_ds/x", "reserved_prefix"],
    ];
    for (const [path, reason] of cases) {
      const res = await createDeploy(ana, site, [
        { path, hash: sha("x"), size: 1 },
      ]);
      expect(res.status, reason).toBe(400);
      expect((res.body as any).error).toMatchObject({
        code: "invalid_path",
        details: { path, reason },
      });
    }
  });

  test("M1-PATH-002 unusual valid paths are served at the same path", async () => {
    const { ana, site } = await freshSite();
    const long = `${"abcdefghi/".repeat(102)}abcd`;
    await deploySite(ana, site, {
      ".well-known/security.txt": "contact",
      "assets/Logo.PNG": "png",
      "docs/español.html": "hola",
      [long]: "long",
      "_dsx/a.txt": "ok",
    });
    expect((await edgeGet(site, "/.well-known/security.txt")).text).toBe(
      "contact",
    );
    expect((await edgeGet(site, "/assets/Logo.PNG")).text).toBe("png");
    expect((await edgeGet(site, "/docs/espa%C3%B1ol.html")).text).toBe("hola");
    expect((await edgeGet(site, `/${long}`)).text).toBe("long");
    expect((await edgeGet(site, "/_dsx/a.txt")).text).toBe("ok");
  });

  test("M1-PATH-003 Index.html and index.html are different files", async () => {
    const { ana, site } = await freshSite();
    await deploySite(ana, site, {
      "Index.html": "upper",
      "index.html": "lower",
    });
    expect((await edgeGet(site, "/Index.html")).text).toBe("upper");
    expect((await edgeGet(site, "/index.html")).text).toBe("lower");
  });
});

describeProfile("default", "uploads", () => {
  async function oneUpload(content: string) {
    const { ana, site } = await freshSite();
    const res = await createDeploy(ana, site, [entry("f.bin", content)]);
    return { ana, site, deploy: res.body, u: res.body.uploads![0]! };
  }

  // On AWS S3 refuses, with its own codes (spec/milestone-3/storage.md#uploads).
  const hashMismatch = either([422, "hash_mismatch"], [400, "BadDigest"]);
  const sizeMismatch = either(
    [422, "size_mismatch"],
    [403, "SignatureDoesNotMatch"],
  );
  const refused = async (
    u: Parameters<typeof upload>[0],
    content: string,
    [status, code]: (string | number)[],
  ) => {
    const res = await upload(u, content);
    expect([res.status, res.body?.error.code]).toEqual([status, code]);
  };
  const missing = async (ana: TestUser, site: string, id: string) =>
    ((await finalize(ana, site, id)).body as any).error.details.missing;

  test("M1-UPLOAD-001 a body with another SHA-256 answers 422 hash_mismatch; finalize still misses it", async () => {
    const { ana, site, deploy, u } = await oneUpload("abcd");
    await refused(u, "abce", hashMismatch);
    expect(await missing(ana, site, deploy.id)).toEqual([sha("abcd")]);
  });

  test("M1-UPLOAD-002 a longer body answers 422 size_mismatch", async () => {
    const { ana, site, deploy, u } = await oneUpload("abcd");
    // S3 may close the connection before a large body is sent.
    await refused(u, either("abcd".repeat(100_000), "abcdefgh"), sizeMismatch);
    expect(await missing(ana, site, deploy.id)).toEqual([sha("abcd")]);
  });

  test("M1-UPLOAD-003 a shorter body answers 422 size_mismatch", async () => {
    const { ana, site, deploy, u } = await oneUpload("abcd");
    await refused(u, "ab", sizeMismatch);
    expect(await missing(ana, site, deploy.id)).toEqual([sha("abcd")]);
  });

  test("M1-UPLOAD-004 a token with one character changed answers 403 invalid_upload_token", async () => {
    const { u } = await oneUpload("abcd");
    // One character of the signature: it ends the token on Docker and is a
    // query parameter on AWS.
    const at = onAws
      ? u.url.indexOf("X-Amz-Signature=") + "X-Amz-Signature=".length
      : u.url.length - 1;
    const other = either(["A", "B"], ["0", "1"]);
    const altered = `${u.url.slice(0, at)}${u.url[at] === other[0] ? other[1] : other[0]}${u.url.slice(at + 1)}`;
    await refused(
      { ...u, url: altered },
      "abcd",
      either([403, "invalid_upload_token"], [403, "SignatureDoesNotMatch"]),
    );
  });

  test("M1-UPLOAD-005 sending the same blob again answers 204", async () => {
    const { u } = await oneUpload("abcd");
    expect((await upload(u, "abcd")).status).toBe(UPLOADED);
    expect((await upload(u, "abcd")).status).toBe(UPLOADED);
  });

  test("M1-UPLOAD-006 the upload URL works with the given headers and no Authorization", async () => {
    const { u } = await oneUpload("abcd");
    expect(Object.keys(u.headers).sort()).toEqual(
      either(
        ["content-type"],
        ["content-length", "content-type", "x-amz-checksum-sha256"],
      ),
    );
    expect(u.headers["content-type"]).toBe("application/octet-stream");
    expect((await upload(u, "abcd")).status).toBe(UPLOADED);
  });

  test("M1-UPLOAD-007 an upload URL cannot write a blob for another deploy, site, hash or size", async () => {
    const { ana, site, deploy, u } = await oneUpload("abcd");
    const forged = (change: Record<string, string | number>) => {
      // AWS: the staging key holds the site, deploy and hash, and the size
      // and checksum are signed headers.
      if (onAws) {
        const [key, value] = Object.entries(change)[0]!;
        if (key === "z") return u;
        const old = { d: deploy.id, s: site, h: sha("abcd") }[key]!;
        return { ...u, url: u.url.replace(`/${old}`, `/${value}`) };
      }
      const [prefix, signature] = new URL(u.url).pathname
        .split("/uploads/")[1]!
        .split(".") as [string, string];
      const claims = JSON.parse(Buffer.from(prefix, "base64url").toString());
      const altered = Buffer.from(
        JSON.stringify({ ...claims, ...change }),
      ).toString("base64url");
      return {
        ...u,
        url: u.url.replace(`${prefix}.${signature}`, `${altered}.${signature}`),
      };
    };
    const changes: Record<string, string | number>[] = [
      { d: "dep_other" },
      { s: uniqueName("other") },
      { h: sha("zzzz") },
      { z: 4 },
    ];
    for (const change of changes) {
      // On AWS the size claim is tried with a body of another size.
      const body = onAws && "z" in change ? "zzzzz" : "zzzz";
      expect(either([403, 422], [400, 403])).toContain(
        (await upload(forged(change), body)).status,
      );
    }
    expect(either([403, 422], [400, 403])).toContain(
      (await upload(u, "zzzz")).status,
    );
    expect(
      ((await finalize(ana, site, deploy.id)).body as any).error.code,
    ).toBe("deploy_incomplete");
  });

  test("M1-UPLOAD-008 a zero-byte file uploads with an empty body and is served with Content-Length: 0", async () => {
    const { ana, site } = await freshSite();
    const created = await createAndUpload(ana, site, {
      "empty.txt": "",
      "index.html": "x",
    });
    expect((await finalize(ana, site, created.id)).status).toBe(200);
    const res = await edgeGet(site, "/empty.txt");
    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe("0");
  });
});

describeProfile("default", "limits", () => {
  test("M1-LIMIT-001 2,001 entries answer 413 too_many_files; 2,000 answer 201", async () => {
    const { ana, site } = await freshSite();
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `f/${i}.txt`,
        hash: sha(`${i}`),
        size: 1,
      }));
    const over = await createDeploy(ana, site, files(2001));
    expect(over.status).toBe(413);
    expect((over.body as any).error).toMatchObject({
      code: "too_many_files",
      details: { max: 2000 },
    });
    expect((await createDeploy(ana, site, files(2000))).status).toBe(201);
  });

  test("M1-LIMIT-002 a 10,485,761-byte entry answers 413 file_too_large naming it; 10,485,760 answers 201", async () => {
    const { ana, site } = await freshSite();
    const over = await createDeploy(ana, site, [
      { path: "big.bin", hash: sha("x"), size: 10 * MiB + 1 },
    ]);
    expect(over.status).toBe(413);
    expect((over.body as any).error).toMatchObject({
      code: "file_too_large",
      details: { path: "big.bin" },
    });
    expect(
      (
        await createDeploy(ana, site, [
          { path: "big.bin", hash: sha("x"), size: 10 * MiB },
        ])
      ).status,
    ).toBe(201);
  });

  test("M1-LIMIT-003 sizes adding up to 52,428,801 answer 413 site_too_large; 52,428,800 answer 201", async () => {
    const { ana, site } = await freshSite();
    const five = Array.from({ length: 5 }, (_, i) => ({
      path: `p${i}.bin`,
      hash: sha(`${i}`),
      size: 10 * MiB,
    }));
    const over = await createDeploy(ana, site, [
      ...five,
      { path: "one.bin", hash: sha("one"), size: 1 },
    ]);
    expect(over.status).toBe(413);
    expect((over.body as any).error.code).toBe("site_too_large");
    expect((await createDeploy(ana, site, five)).status).toBe(201);
  });

  test("M1-LIMIT-004 a request body over 4 MiB answers 413 payload_too_large", async () => {
    const { ana, site } = await freshSite();
    const res = await api("POST", `/sites/${site}/deploys`, {
      token: ana.token,
      body: { files: [{ path: "x".repeat(4 * MiB), hash: sha("x"), size: 1 }] },
    });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("payload_too_large");
  });

  test("M1-LIMIT-008 every error response has code, message and requestId equal to X-Request-Id", async () => {
    const { ana } = await freshSite();
    const responses = [
      await api("GET", "/sites"),
      await api("GET", `/sites/${uniqueName("none")}`, { token: ana.token }),
      await api("POST", "/sites", { token: ana.token, body: { name: "Bad" } }),
      await api("PATCH", "/sites", { token: ana.token }),
      await api("GET", "/no/such/route", { token: ana.token }),
    ];
    for (const res of responses) {
      expect(typeof res.body.error.code).toBe("string");
      expect(res.body.error.message.length).toBeGreaterThan(0);
      expect(res.body.error.requestId).toBe(res.headers.get("x-request-id"));
    }
  });
});

describeProfile("tight", "configured limits", () => {
  test("M1-LIMIT-005 with 3 deploys per hour, the fourth answers 429 with a positive integer Retry-After", async () => {
    const { ana, site } = await freshSite();
    for (let i = 0; i < 3; i++)
      expect(
        (await createDeploy(ana, site, [entry("a.txt", `${i}`)])).status,
      ).toBe(201);
    const res = await createDeploy(ana, site, [entry("a.txt", "4")]);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
  });

  test("M1-LIMIT-006 with 2 claims per hour, the third answers 429", async () => {
    const ana = newUser("Ana");
    expect((await claim(ana, uniqueName("c1"), PUBLIC)).status).toBe(201);
    expect((await claim(ana, uniqueName("c2"), PUBLIC)).status).toBe(201);
    const res = await claim(ana, uniqueName("c3"), PUBLIC);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("rate_limited");
  });

  test("M1-LIMIT-007 with DROPSITE_MAX_FILE_BYTES=1024, a 1,025-byte file answers 413 with details.max 1024", async () => {
    const { ana, site } = await freshSite();
    const res = await createDeploy(ana, site, [
      { path: "a.bin", hash: sha("a"), size: 1025 },
    ]);
    expect(res.status).toBe(413);
    expect((res.body as any).error).toMatchObject({
      code: "file_too_large",
      details: { max: 1024 },
    });
  });
});
