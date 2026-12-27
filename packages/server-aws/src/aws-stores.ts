/** The S3 bucket and KeyValueStore the deployment names in its settings. */
import { CloudFrontKeyValueStoreClient } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { S3Client } from "@aws-sdk/client-s3";
import {
  createKvsEdgeStore,
  createS3ObjectStore,
  type EdgeStore,
  type ObjectStore,
} from "@dropsite/adapter-storage-s3";
import { required, type Env } from "./settings.js";

export function awsStores(env: Env): {
  objects: ObjectStore;
  edge: EdgeStore;
} {
  return {
    objects: createS3ObjectStore(
      // Otherwise a presigned URL carries the checksum of an empty body.
      new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" }),
      required(env, "DROPSITE_BUCKET"),
    ),
    edge: createKvsEdgeStore(
      // The KeyValueStore's data API is global, signed for us-east-1.
      new CloudFrontKeyValueStoreClient({ region: "us-east-1" }),
      required(env, "DROPSITE_KVS_ARN"),
    ),
  };
}
