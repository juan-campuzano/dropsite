/**
 * The AWS SDK bindings of `ObjectStore` and `EdgeStore`.
 */
import {
  DeleteKeyCommand,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  ListKeysCommand,
  PutKeyCommand,
  type CloudFrontKeyValueStoreClient,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
// The KeyValueStore's data API is signed with SigV4A.
import "@aws-sdk/signature-v4a";
import type { EdgeStore, ObjectStore } from "./stores.js";

/** The most keys one `DeleteObjects` request takes. */
const DELETE_BATCH = 1000;
const WRITE_ATTEMPTS = 5;

const toBase64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");

const nameOf = (error: unknown) => (error as { name?: string })?.name;

/**
 * The client must be built with `requestChecksumCalculation: "WHEN_REQUIRED"`,
 * so a presigned URL does not carry the checksum of an empty body.
 */
export function createS3ObjectStore(
  client: S3Client,
  bucket: string,
): ObjectStore {
  return {
    async presignPut(key, request) {
      const checksum = toBase64(request.sha256);
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          ContentType: request.contentType,
          ContentLength: request.size,
          ChecksumSHA256: checksum,
        }),
        {
          expiresIn: request.expiresInSeconds,
          // Signed headers, not query parameters, so S3 enforces them.
          signableHeaders: new Set(["content-type", "content-length"]),
          unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
        },
      );
      return {
        url,
        headers: {
          "content-type": request.contentType,
          "content-length": String(request.size),
          "x-amz-checksum-sha256": checksum,
        },
      };
    },

    async head(key) {
      try {
        const object = await client.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: key,
            ChecksumMode: "ENABLED",
          }),
        );
        return {
          size: object.ContentLength ?? 0,
          sha256: object.ChecksumSHA256
            ? Buffer.from(object.ChecksumSHA256, "base64").toString("hex")
            : null,
        };
      } catch (error) {
        if (nameOf(error) === "NotFound") return null;
        throw error;
      }
    },

    async list(prefix) {
      const found: { key: string; size: number }[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        for (const object of page.Contents ?? [])
          found.push({ key: object.Key!, size: object.Size ?? 0 });
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return found;
    },

    async copy(from, to, headers) {
      await client.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: to,
          CopySource: `${bucket}/${from.split("/").map(encodeURIComponent).join("/")}`,
          MetadataDirective: "REPLACE",
          ContentType: headers.contentType,
          CacheControl: headers.cacheControl,
          ChecksumAlgorithm: "SHA256",
        }),
      );
    },

    async put(key, body, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    },

    async get(key) {
      try {
        const object = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
        );
        return object.Body!.transformToWebStream() as ReadableStream<Uint8Array>;
      } catch (error) {
        if (nameOf(error) === "NoSuchKey") return null;
        throw error;
      }
    },

    async delete(keys) {
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        const result = await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: keys.slice(i, i + DELETE_BATCH).map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        );
        // S3 answers 200 and lists what it could not delete.
        const failed = result.Errors?.[0];
        if (failed)
          throw new Error(`could not delete ${failed.Key}: ${failed.Code}`);
      }
    },
  };
}

/** Whether a write lost a race for the store's entity tag. */
function isStale(error: unknown): boolean {
  const name = nameOf(error);
  return (
    name === "ConflictException" ||
    (name === "ValidationException" &&
      /pre-?condition/i.test((error as Error).message))
  );
}

export function createKvsEdgeStore(
  client: CloudFrontKeyValueStoreClient,
  kvsArn: string,
): EdgeStore {
  /** Writes need the store's entity tag, which every write changes. */
  async function write(send: (etag: string) => Promise<unknown>) {
    for (let attempt = 1; ; attempt++) {
      const { ETag } = await client.send(
        new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }),
      );
      try {
        await send(ETag!);
        return;
      } catch (error) {
        if (!isStale(error) || attempt >= WRITE_ATTEMPTS) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * 100 * attempt),
        );
      }
    }
  }

  async function get(key: string): Promise<string | null> {
    try {
      const found = await client.send(
        new GetKeyCommand({ KvsARN: kvsArn, Key: key }),
      );
      return found.Value ?? null;
    } catch (error) {
      if (nameOf(error) === "ResourceNotFoundException") return null;
      throw error;
    }
  }

  return {
    get,

    put: (key, value) =>
      write((etag) =>
        client.send(
          new PutKeyCommand({
            KvsARN: kvsArn,
            Key: key,
            Value: value,
            IfMatch: etag,
          }),
        ),
      ),

    async delete(key) {
      if ((await get(key)) === null) return;
      await write(async (etag) => {
        try {
          await client.send(
            new DeleteKeyCommand({
              KvsARN: kvsArn,
              Key: key,
              IfMatch: etag,
            }),
          );
        } catch (error) {
          if (nameOf(error) !== "ResourceNotFoundException") throw error;
        }
      });
    },

    async keys() {
      const found: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListKeysCommand({ KvsARN: kvsArn, NextToken: token }),
        );
        for (const item of page.Items ?? []) found.push(item.Key!);
        token = page.NextToken;
      } while (token);
      return found;
    },
  };
}
