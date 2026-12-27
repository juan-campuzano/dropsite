// The deployed Lambda@Edge entry point. It uses the AWS SDK of the Lambda
// Node.js runtime, and finds the bucket from the request's origin, as
// Lambda@Edge has no environment variables.
import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createNotFoundHandler } from "./not-found.mjs";

const clients = new Map();

function client(region) {
  if (!clients.has(region)) clients.set(region, new S3Client({ region }));
  return clients.get(region);
}

/** Without permission to list the bucket, S3 answers 403 for a missing key. */
const isMissing = (error) =>
  [403, 404].includes(error?.$metadata?.httpStatusCode);

export const handler = createNotFoundHandler((request) => {
  const [, Bucket, region] = /^(.+)\.s3[.-]([a-z0-9-]+)\.amazonaws\.com$/.exec(
    request.origin.s3.domainName,
  );
  const s3 = client(region);
  return {
    async exists(Key) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket, Key }));
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    async read(Key, maxBytes) {
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket, Key }));
        if (object.ContentLength > maxBytes) {
          object.Body.destroy();
          return null;
        }
        return Buffer.from(await object.Body.transformToByteArray());
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
  };
});
