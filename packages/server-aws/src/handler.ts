/**
 * The Lambda entry points: `handler` answers the function URL with response
 * streaming, `maintenance` runs on the daily schedule.
 */
import { readFile } from "node:fs/promises";
import { SSMClient } from "@aws-sdk/client-ssm";
import { createJsonLogger } from "@dropsite/server";
import type { Hono } from "hono";
import { streamHandle } from "hono/aws-lambda";
import { createAwsApp, type AwsApp } from "./app.js";
import { awsStores } from "./aws-stores.js";
import { lazyApp } from "./start.js";
import { withSecrets } from "./settings.js";

async function start(): Promise<AwsApp> {
  const env = await withSecrets(process.env, new SSMClient({}));
  // The deploy puts the built browser SDK beside the bundle.
  const sdkScript = await readFile(
    new URL("./sdk.js", import.meta.url),
    "utf8",
  ).catch(() => undefined);
  return createAwsApp({ env, ...awsStores(env), sdkScript });
}

const lambda = lazyApp(start, createJsonLogger());

export const handler: ReturnType<typeof streamHandle> = streamHandle({
  fetch: lambda.fetch,
} as unknown as Hono);

export const maintenance = async () => (await lambda.app()).maintenance();
