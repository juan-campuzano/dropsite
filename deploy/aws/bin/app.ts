/**
 * The CDK app (spec/milestone-3/deploy.md#the-cdk-app). Settings come from
 * context: `-c appsDomain=apps.example.com -c apiHost=api.example.com
 * -c budgetEmail=you@example.com`, and optionally `-c concurrency=10` and
 * `-c 'settings={"DROPSITE_SIGNUP":"open"}'`. Secrets are not settings: they
 * are SSM parameters.
 */
import { App } from "aws-cdk-lib";
import { DnsStack } from "../lib/dns-stack.js";
import { DropsiteStack } from "../lib/dropsite-stack.js";
import { parseConcurrency } from "../lib/settings.js";

const app = new App();

function setting(name: string): string {
  const value = app.node.tryGetContext(name) as string | undefined;
  if (!value) throw new Error(`Set ${name} with -c ${name}=...`);
  return value;
}

// CloudFront's certificates and Lambda@Edge live in us-east-1.
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: "us-east-1",
};
const appsDomain = setting("appsDomain");
const dns = new DnsStack(app, "Dns", { env, appsDomain });
new DropsiteStack(app, "Dropsite", {
  env,
  appsDomain,
  apiHost: setting("apiHost"),
  budgetEmail: setting("budgetEmail"),
  concurrency: parseConcurrency(app.node.tryGetContext("concurrency")),
  settings: JSON.parse(
    (app.node.tryGetContext("settings") as string | undefined) ?? "{}",
  ) as Record<string, string>,
  zone: dns.zone,
});
