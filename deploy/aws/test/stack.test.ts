// The synthesized template, without bundling and without an AWS account.
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, test } from "vitest";
import { DnsStack } from "../lib/dns-stack.js";
import { DropsiteStack } from "../lib/dropsite-stack.js";
import { parseConcurrency } from "../lib/settings.js";

let template: Template;
let dns: Template;

beforeAll(() => {
  const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
  const env = { account: "123456789012", region: "us-east-1" };
  const zone = new DnsStack(app, "Dns", {
    env,
    appsDomain: "apps.example.com",
  });
  const stack = new DropsiteStack(app, "Dropsite", {
    env,
    appsDomain: "apps.example.com",
    apiHost: "api.example.com",
    budgetEmail: "ops@example.com",
    concurrency: 10,
    zone: zone.zone,
  });
  dns = Template.fromStack(zone);
  template = Template.fromStack(stack);
}, 120_000);

const all = () =>
  Object.values(template.toJSON().Resources) as { Type: string }[];

test("concurrency is a positive number or none", () => {
  expect(parseConcurrency(undefined)).toBe(10);
  expect(parseConcurrency("3")).toBe(3);
  expect(parseConcurrency("none")).toBeUndefined();
  for (const value of ["0", "-1", "1.5", "many", ""])
    expect(() => parseConcurrency(value), value).toThrow();
});

describe("the synthesized template", () => {
  test("M3-DEPLOY-001 it has a private bucket, a budget, no database and no secret value", () => {
    template.resourceCountIs("AWS::S3::Bucket", 1);
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    template.resourceCountIs("AWS::Budgets::Budget", 1);
    expect(
      all().filter((r) => /RDS|DynamoDB|DSQL|SecretsManager/.test(r.Type)),
    ).toEqual([]);
    template.hasParameter("OriginSecret", { NoEcho: true });
    // The origin secret appears only as a reference to that parameter.
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        Origins: Match.arrayWith([
          Match.objectLike({
            OriginCustomHeaders: [
              {
                HeaderName: "x-dropsite-origin-secret",
                HeaderValue: { Ref: "OriginSecret" },
              },
            ],
          }),
        ]),
      },
    });
    const functions = Object.values(
      template.findResources("AWS::Lambda::Function"),
    ) as { Properties: { Environment?: { Variables: object } } }[];
    const variables = functions.flatMap((f) =>
      Object.keys(f.Properties.Environment?.Variables ?? {}),
    );
    expect(variables.filter((v) => /SECRET|DATABASE|PASSWORD/.test(v))).toEqual(
      [],
    );
  });

  test("CloudFront and the edge function read only sites/*", () => {
    const reads: unknown[] = [];
    for (const policy of Object.values(
      template.findResources("AWS::S3::BucketPolicy"),
    ) as {
      Properties: {
        PolicyDocument: {
          Statement: {
            Effect: string;
            Principal?: { Service?: string };
            Resource: unknown;
          }[];
        };
      };
    }[])
      for (const statement of policy.Properties.PolicyDocument.Statement)
        if (statement.Principal?.Service === "cloudfront.amazonaws.com")
          reads.push(statement.Resource);
    expect(reads).toHaveLength(1);
    expect(JSON.stringify(reads[0])).toContain('"/sites/*"');
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Principal: { Service: "edgelambda.amazonaws.com" },
          }),
        ]),
      },
    });
  });

  test("the API function alone may call the model, and streams are not compressed", () => {
    const grants = Object.values(template.findResources("AWS::IAM::Policy"))
      .flatMap(
        (policy) =>
          (
            policy as {
              Properties: {
                PolicyDocument: {
                  Statement: { Action: unknown; Resource: unknown }[];
                };
              };
            }
          ).Properties.PolicyDocument.Statement,
      )
      .filter((statement) => JSON.stringify(statement).includes("bedrock:"));
    expect(grants).toHaveLength(1);
    expect(grants[0]!.Action).toBe("bedrock:InvokeModelWithResponseStream");
    expect(JSON.stringify(grants[0]!.Resource)).toContain(
      ":bedrock:us-east-1::foundation-model/amazon.nova-micro-v1:0",
    );
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          DROPSITE_AI_PROVIDER: "bedrock",
          DROPSITE_AI_MODEL: "amazon.nova-micro-v1:0",
        }),
      },
    });
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        DefaultCacheBehavior: Match.objectLike({ Compress: false }),
      },
    });
  });

  test("an inference profile is granted with the model it routes to", () => {
    const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    const env = { account: "123456789012", region: "us-east-1" };
    const { zone } = new DnsStack(app, "Dns", {
      env,
      appsDomain: "apps.example.com",
    });
    const build = (id: string, model: string) =>
      new DropsiteStack(app, id, {
        env,
        appsDomain: "apps.example.com",
        apiHost: "api.example.com",
        budgetEmail: "ops@example.com",
        concurrency: 10,
        settings: { DROPSITE_AI_MODEL: model },
        zone,
      });
    const policies = JSON.stringify(
      Template.fromStack(
        build("Profile", "us.amazon.nova-micro-v1:0"),
      ).findResources("AWS::IAM::Policy"),
    );
    expect(policies).toContain("inference-profile/us.amazon.nova-micro-v1:0");
    expect(policies).toContain(
      ":bedrock:*::foundation-model/amazon.nova-micro-v1:0",
    );
    expect(() =>
      build("Arn", "arn:aws:bedrock:us-east-1:1:inference-profile/x"),
    ).toThrow("not its ARN");
  }, 120_000);

  test("M4-RT-012 only the API function's role may publish events", () => {
    type Statement = { Action: unknown };
    const publishers = Object.values(
      template.findResources("AWS::IAM::Policy"),
    ).flatMap((policy) => {
      const { PolicyDocument, Roles } = (
        policy as {
          Properties: {
            PolicyDocument: { Statement: Statement[] };
            Roles: { Ref: string }[];
          };
        }
      ).Properties;
      return PolicyDocument.Statement.some((s) =>
        JSON.stringify(s.Action).includes("appsync:"),
      )
        ? Roles.map((role) => role.Ref)
        : [];
    });
    expect(publishers).toHaveLength(1);
    expect(publishers[0]).toMatch(/^ApiServiceRole/);
    template.hasResourceProperties("AWS::AppSync::Api", {
      EventConfig: Match.objectLike({
        DefaultPublishAuthModes: [{ AuthType: "AWS_IAM" }],
        DefaultSubscribeAuthModes: [{ AuthType: "AWS_LAMBDA" }],
        ConnectionAuthModes: [{ AuthType: "AWS_LAMBDA" }],
      }),
    });
    template.hasResourceProperties("AWS::AppSync::ChannelNamespace", {
      Name: "ds",
    });
  });

  test("two distributions, the functions and their store, the API and the schedule", () => {
    template.resourceCountIs("AWS::CloudFront::Distribution", 2);
    template.resourceCountIs("AWS::CloudFront::Function", 3);
    template.resourceCountIs("AWS::CloudFront::KeyValueStore", 1);
    template.resourceCountIs("AWS::Scheduler::Schedule", 1);
    template.hasResourceProperties("AWS::Lambda::Url", {
      AuthType: "NONE",
      InvokeMode: "RESPONSE_STREAM",
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      ReservedConcurrentExecutions: 10,
      Timeout: 60,
    });
    dns.resourceCountIs("AWS::Route53::HostedZone", 1);
  });
});
