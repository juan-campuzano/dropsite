/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { unpackArchive } from "../src/archive.js";
import { DEFAULT_LIMITS, type Limits } from "../src/limits.js";
import { zip, type ZipEntry } from "../src/testing/zip.js";

const file = (name: string, content = name): ZipEntry => ({ name, content });

async function unpack(entries: ZipEntry[], limits: Partial<Limits> = {}) {
  const stored = new Map<string, string>();
  const files = await unpackArchive(
    zip(entries),
    { ...DEFAULT_LIMITS, ...limits },
    async (hash, content) => void stored.set(hash, content.toString()),
  );
  return { files, stored, paths: files.map((f) => f.path) };
}

const refusal = async (
  entries: ZipEntry[],
  limits: Partial<Limits> = {},
): Promise<[string, unknown]> => {
  const error = await unpack(entries, limits).then(
    () => null,
    (e: any) => e,
  );
  return [error.code, error.details?.reason];
};

describe("archive deploys", () => {
  test("a zipped folder deploys its contents, without what the CLI leaves out", async () => {
    const { files, stored, paths } = await unpack([
      { name: "site/" },
      file("site/index.html", "<h1>hi</h1>"),
      { name: "site/css/a.css", content: "a{}", stored: true },
      file("site/.well-known/x"),
      file("site/sub/AGENTS.md"),
      file("site/AGENTS.md"),
      file("site/.env"),
      file("site/.git/HEAD"),
      file("site/node_modules/a/index.js"),
      file("site/dropsite.json"),
      file("site/sub/.well-known/y"),
      file("__MACOSX/site/._index.html"),
    ]);
    expect(paths).toEqual([
      "index.html",
      "css/a.css",
      ".well-known/x",
      "sub/AGENTS.md",
    ]);
    const hash = createHash("sha256").update("<h1>hi</h1>").digest("hex");
    expect(files[0]).toEqual({ path: "index.html", hash, size: 11 });
    expect(stored.get(hash)).toBe("<h1>hi</h1>");
  });

  test("files at the root keep their paths", async () => {
    expect((await unpack([file("index.html"), file("a/b")])).paths).toEqual([
      "index.html",
      "a/b",
    ]);
  });

  test("unsafe names, special files and odd entries are refused", async () => {
    const ok = file("index.html");
    for (const name of ["../x", "a/../../x", "/etc/passwd", "a\\b", "_ds/x"])
      expect((await refusal([ok, file(name)]))[0], name).toBe("invalid_path");
    expect((await refusal([file("site/_ds/x"), file("site/a")]))[0]).toBe(
      "invalid_path",
    );
    expect(
      await refusal([ok, { name: "ln", content: "/etc", mode: 0o120777 }]),
    ).toEqual(["invalid_archive", "special_file"]);
    expect(await refusal([ok, { name: "s", content: "x", flags: 1 }])).toEqual([
      "invalid_archive",
      "encrypted",
    ]);
    expect(
      await refusal([ok, { name: "s", content: "x", method: 12 }]),
    ).toEqual(["invalid_archive", "unsupported_compression"]);
    expect((await refusal([file("a"), file("a")]))[0]).toBe("duplicate_path");
    expect(await refusal([file("a"), file("a/b"), file("c")])).toEqual([
      "invalid_archive",
      "conflicting_paths",
    ]);
    expect(await refusal([file(".env"), { name: "d/" }])).toEqual([
      "invalid_archive",
      "no_files",
    ]);
  });

  test("limits count the unpacked bytes, whatever the headers claim", async () => {
    const big = { name: "big", content: "a".repeat(100_000), claimedSize: 1 };
    expect((await refusal([big], { maxFileBytes: 1000 }))[0]).toBe(
      "file_too_large",
    );
    expect(
      (
        await refusal([big, { ...big, name: "b" }], { maxDeployBytes: 150_000 })
      ).at(0),
    ).toBe("site_too_large");
    expect(
      (await refusal([file("a"), file("b")], { maxFilesPerDeploy: 1 }))[0],
    ).toBe("too_many_files");
  });

  test("what is not a zip is refused", async () => {
    await expect(
      unpackArchive(
        Buffer.from("not a zip at all, but long enough to look at"),
        DEFAULT_LIMITS,
        async () => {},
      ),
    ).rejects.toMatchObject({
      code: "invalid_archive",
      details: { reason: "not_a_zip" },
    });
  });

  test("a failure to store is not blamed on the archive", async () => {
    await expect(
      unpackArchive(zip([file("a")]), DEFAULT_LIMITS, async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
  });
});
