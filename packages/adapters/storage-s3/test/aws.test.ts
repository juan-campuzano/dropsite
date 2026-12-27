// The SDK bindings against a fake network: requests are built and signed for
// real, and answered here.
import { CloudFrontKeyValueStoreClient } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, test } from "vitest";
import { createKvsEdgeStore, createS3ObjectStore } from "../src/index.js";

interface Sent {
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  body?: unknown;
}

type Answer = {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
};

/** A request handler that records requests and answers from a queue. */
function network(answer: (sent: Sent) => Answer) {
  const sent: Sent[] = [];
  return {
    sent,
    handler: {
      async handle(request: Sent) {
        sent.push(request);
        const { status = 200, headers = {}, body = "" } = answer(request);
        return {
          response: {
            statusCode: status,
            headers,
            body: new Response(body).body,
          },
        };
      },
    },
  };
}

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "not-a-real-secret",
};

function s3(answer: (sent: Sent) => Answer = () => ({})) {
  const net = network(answer);
  const client = new S3Client({
    region: "us-east-1",
    credentials,
    requestChecksumCalculation: "WHEN_REQUIRED",
    requestHandler: net.handler,
  });
  return { store: createS3ObjectStore(client, "my-bucket"), sent: net.sent };
}

const HASH = "a".repeat(64);
const HASH_BASE64 = Buffer.from(HASH, "hex").toString("base64");

describe("S3 bindings", () => {
  test("M3-STORAGE-001 a presigned URL signs the type, length and SHA-256 as headers", async () => {
    const { store, sent } = s3();
    const { url, headers } = await store.presignPut("staging/a/b/c", {
      contentType: "image/png",
      size: 3,
      sha256: HASH,
      expiresInSeconds: 600,
    });
    const signed = new URL(url);
    expect(signed.pathname).toContain("staging/a/b/c");
    expect(signed.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(signed.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;x-amz-checksum-sha256",
    );
    // No checksum of an empty body slipped into the URL.
    expect(url).not.toMatch(/crc32/i);
    expect(headers).toEqual({
      "content-type": "image/png",
      "content-length": "3",
      "x-amz-checksum-sha256": HASH_BASE64,
    });
    expect(sent).toHaveLength(0);
  });

  test("a copy sets how the object is served and keeps a SHA-256", async () => {
    const { store, sent } = s3(() => ({
      body: "<CopyObjectResult><ETag>x</ETag></CopyObjectResult>",
    }));
    await store.copy("staging/a/b c", "sites/a/d/b c", {
      contentType: "text/plain",
      cacheControl: "no-cache",
    });
    expect(sent[0]!.headers).toMatchObject({
      "x-amz-copy-source": "my-bucket/staging/a/b%20c",
      "x-amz-metadata-directive": "REPLACE",
      "content-type": "text/plain",
      "cache-control": "no-cache",
      "x-amz-checksum-algorithm": "SHA256",
    });
  });

  test("a missing object is null, and the checksum comes back as hex", async () => {
    const missing = s3(() => ({ status: 404 }));
    expect(await missing.store.head("x")).toBeNull();
    const found = s3(() => ({
      headers: {
        "content-length": "3",
        "x-amz-checksum-sha256": HASH_BASE64,
      },
    }));
    expect(await found.store.head("x")).toEqual({ size: 3, sha256: HASH });
    const gone = s3(() => ({
      status: 404,
      body: "<Error><Code>NoSuchKey</Code></Error>",
    }));
    expect(await gone.store.get("x")).toBeNull();
  });

  test("listing follows the pages, and deletes go in batches of 1000", async () => {
    const page = (key: string, next?: string) =>
      `<ListBucketResult><IsTruncated>${next !== undefined}</IsTruncated>` +
      (next ? `<NextContinuationToken>${next}</NextContinuationToken>` : "") +
      `<Contents><Key>${key}</Key><Size>2</Size></Contents></ListBucketResult>`;
    const listing = s3((sent) => ({
      body: sent.query["continuation-token"]
        ? page("p/2")
        : page("p/1", "more"),
    }));
    expect(await listing.store.list("p/")).toEqual([
      { key: "p/1", size: 2 },
      { key: "p/2", size: 2 },
    ]);

    const deleting = s3(() => ({ body: "<DeleteResult></DeleteResult>" }));
    await deleting.store.delete(
      Array.from({ length: 1001 }, (_, i) => `k${i}`),
    );
    expect(deleting.sent).toHaveLength(2);

    const refused = s3(() => ({
      body: "<DeleteResult><Error><Key>k</Key><Code>AccessDenied</Code></Error></DeleteResult>",
    }));
    await expect(refused.store.delete(["k"])).rejects.toThrow(/AccessDenied/);
  });
});

const ARN = "arn:aws:cloudfront::123456789012:key-value-store/abc";

function kvs(answer: (sent: Sent) => Answer) {
  const net = network(answer);
  const client = new CloudFrontKeyValueStoreClient({
    region: "us-east-1",
    credentials,
    requestHandler: net.handler,
  });
  return { store: createKvsEdgeStore(client, ARN), sent: net.sent };
}

const json = (body: unknown, status = 200, headers = {}): Answer => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
const error = (name: string, status: number, message = name) =>
  json({ message }, status, { "x-amzn-errortype": name });

describe("KeyValueStore bindings", () => {
  test("a write is signed with SigV4A and retried when another write got there first", async () => {
    let puts = 0;
    let version = 0;
    const { store, sent } = kvs((request) => {
      if (request.method === "PUT")
        return ++puts === 1
          ? error("ConflictException", 409)
          : json({}, 200, { etag: "v9" });
      return json({}, 200, { etag: `v${++version}` });
    });
    await store.put("my-site", "{}");
    const writes = sent.filter((s) => s.method === "PUT");
    expect(writes.map((w) => w.headers["if-match"])).toEqual(["v1", "v2"]);
    expect(writes[0]!.headers.authorization).toMatch(
      /^AWS4-ECDSA-P256-SHA256 /,
    );
  });

  test("a missing key reads as null and deleting it writes nothing", async () => {
    const { store, sent } = kvs(() => error("ResourceNotFoundException", 404));
    expect(await store.get("gone")).toBeNull();
    await store.delete("gone");
    expect(sent.every((s) => s.method === "GET")).toBe(true);
  });

  test("keys follows the pages", async () => {
    const { store } = kvs((request) =>
      request.query.NextToken
        ? json({ Items: [{ Key: "b" }] })
        : json({ Items: [{ Key: "a" }], NextToken: "more" }),
    );
    expect(await store.keys()).toEqual(["a", "b"]);
  });
});
