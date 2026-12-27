import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  CfnParameter,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as schedulerTargets from "aws-cdk-lib/aws-scheduler-targets";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";

/**
 * AI settings unless the operator changes them. Each site's AI stays off until
 * its owner turns it on.
 */
const AI_SETTINGS = {
  DROPSITE_AI_PROVIDER: "bedrock",
  DROPSITE_AI_MODEL: "amazon.nova-micro-v1:0",
};

/** Where the deploy and setup scripts keep the secrets. */
export const SSM_PREFIX = "/dropsite";

const repository = (path: string) =>
  fileURLToPath(new URL(`../../../${path}`, import.meta.url));

export interface DropsiteStackProps extends StackProps {
  appsDomain: string;
  apiHost: string;
  budgetEmail: string;
  /**
   * Most API instances at once; it bounds the cost of abuse. Undefined leaves
   * the account's own quota as the bound.
   */
  concurrency: number | undefined;
  /** Other `DROPSITE_*` settings of the API, such as `DROPSITE_SIGNUP`. */
  settings?: Record<string, string>;
  zone: route53.IHostedZone;
}

/** Everything but the zone (spec/milestone-3/deploy.md#the-cdk-app). */
export class DropsiteStack extends Stack {
  constructor(scope: Construct, id: string, props: DropsiteStackProps) {
    super(scope, id, props);
    const { appsDomain, apiHost, zone } = props;
    const settings: Record<string, string> = {
      ...AI_SETTINGS,
      ...props.settings,
    };

    // Proves to the API that a request came through CloudFront. The deploy
    // script passes it from SSM, so the template never holds it.
    const originSecret = new CfnParameter(this, "OriginSecret", {
      noEcho: true,
      minLength: 32,
    }).valueAsString;

    const bucket = new s3.Bucket(this, "Bucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Sites and user files outlive the stack; teardown empties it.
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: ["staging/", "files-staging/"].map((prefix) => ({
        prefix,
        expiration: Duration.days(1),
      })),
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: [`https://*.${appsDomain}`],
          allowedHeaders: [
            "content-type",
            "content-length",
            "x-amz-checksum-sha256",
          ],
        },
      ],
    });

    const store = new cloudfront.KeyValueStore(this, "Sites");

    const edgeFunction = (
      name: string,
      file: string,
      kvs?: cloudfront.IKeyValueStore,
    ) =>
      new cloudfront.Function(this, name, {
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        keyValueStore: kvs,
        code: cloudfront.FunctionCode.fromInline(
          readFileSync(
            repository(`packages/edge/cloudfront/${file}`),
            "utf8",
          ).replaceAll("__APPS_DOMAIN__", appsDomain),
        ),
      });
    const viewerRequest = edgeFunction(
      "ViewerRequest",
      "viewer-request.js",
      store,
    );
    const viewerResponse = edgeFunction(
      "ViewerResponse",
      "viewer-response.js",
      store,
    );
    const apiViewerRequest = edgeFunction(
      "ApiViewerRequest",
      "api-viewer-request.js",
    );

    const notFound = new lambda.Function(this, "NotFound", {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset(repository("packages/edge/lambda-edge")),
      handler: "handler.handler",
      timeout: Duration.seconds(5),
    });
    notFound.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [bucket.arnForObjects("sites/*")],
      }),
    );

    const apiLogs = new logs.LogGroup(this, "ApiLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const bundling = {
      format: OutputFormat.ESM,
      target: "node22",
      // For the CommonJS dependencies in an ES module bundle.
      banner:
        "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    };

    // Realtime: subscribers connect to AppSync with a ticket the API signed,
    // and only the API publishes (spec/milestone-4/realtime.md).
    const authorizer = new NodejsFunction(this, "RealtimeAuthorizer", {
      entry: repository("packages/server-aws/src/authorizer.ts"),
      handler: "handler",
      projectRoot: repository(""),
      depsLockFilePath: repository("pnpm-lock.yaml"),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(10),
      logGroup: apiLogs,
      environment: {
        DROPSITE_TICKET_KEY_PARAMETER: `${SSM_PREFIX}/DROPSITE_AUTH_SECRET`,
      },
      bundling: { ...bundling, externalModules: ["pg-native"] },
    });
    authorizer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          this.formatArn({
            service: "ssm",
            resource: "parameter",
            resourceName: `${SSM_PREFIX.slice(1)}/DROPSITE_AUTH_SECRET`,
          }),
        ],
      }),
    );
    const events = new appsync.EventApi(this, "Realtime", {
      apiName: "dropsite",
      authorizationConfig: {
        authProviders: [
          {
            authorizationType: appsync.AppSyncAuthorizationType.LAMBDA,
            lambdaAuthorizerConfig: {
              handler: authorizer,
              resultsCacheTtl: Duration.seconds(0),
              validationRegex: "^ds_rt_",
            },
          },
          { authorizationType: appsync.AppSyncAuthorizationType.IAM },
        ],
        connectionAuthModeTypes: [appsync.AppSyncAuthorizationType.LAMBDA],
        defaultSubscribeAuthModeTypes: [
          appsync.AppSyncAuthorizationType.LAMBDA,
        ],
        defaultPublishAuthModeTypes: [appsync.AppSyncAuthorizationType.IAM],
      },
    });
    events.addChannelNamespace("ds");

    const apiFunction = (
      name: string,
      handler: string,
      options: Partial<lambda.FunctionOptions>,
    ) => {
      const fn = new NodejsFunction(this, name, {
        entry: repository("packages/server-aws/src/handler.ts"),
        handler,
        projectRoot: repository(""),
        depsLockFilePath: repository("pnpm-lock.yaml"),
        runtime: lambda.Runtime.NODEJS_22_X,
        memorySize: 512,
        timeout: Duration.seconds(60),
        logGroup: apiLogs,
        environment: {
          ...settings,
          DROPSITE_API_ORIGIN: `https://${apiHost}`,
          DROPSITE_APPSYNC_HTTP_DOMAIN: events.httpDns,
          DROPSITE_APPSYNC_REALTIME_DOMAIN: events.realtimeDns,
          DROPSITE_APPS_DOMAIN: appsDomain,
          DROPSITE_BUCKET: bucket.bucketName,
          DROPSITE_KVS_ARN: store.keyValueStoreArn,
          DROPSITE_SSM_PREFIX: SSM_PREFIX,
        },
        bundling: {
          ...bundling,
          externalModules: ["pg-native"],
          commandHooks: {
            beforeBundling: () => [],
            beforeInstall: () => [],
            // The API serves the browser SDK at /_ds/sdk.js.
            afterBundling: (_input, output) => [
              `cp ${repository("packages/sdk/dist/sdk.js")} ${output}/sdk.js`,
            ],
          },
        },
        ...options,
      });
      bucket.grantReadWrite(fn);
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            "cloudfront-keyvaluestore:DescribeKeyValueStore",
            "cloudfront-keyvaluestore:GetKey",
            "cloudfront-keyvaluestore:PutKey",
            "cloudfront-keyvaluestore:DeleteKey",
            "cloudfront-keyvaluestore:ListKeys",
          ],
          resources: [store.keyValueStoreArn],
        }),
      );
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParametersByPath"],
          resources: [
            this.formatArn({
              service: "ssm",
              resource: "parameter",
              resourceName: SSM_PREFIX.slice(1),
            }),
          ],
        }),
      );
      return fn;
    };

    const api = apiFunction("Api", "handler", {
      reservedConcurrentExecutions: props.concurrency,
    });
    // Only the function that answers requests calls the model.
    if (settings.DROPSITE_AI_PROVIDER === "bedrock")
      api.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["bedrock:InvokeModelWithResponseStream"],
          resources: this.modelArns(settings.DROPSITE_AI_MODEL!),
        }),
      );
    events.grantPublish(api);
    const url = api.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
    const maintenance = apiFunction("Maintenance", "maintenance", {});
    new scheduler.Schedule(this, "Daily", {
      schedule: scheduler.ScheduleExpression.rate(Duration.days(1)),
      target: new schedulerTargets.LambdaInvoke(maintenance),
    });

    const apiOrigin = new origins.FunctionUrlOrigin(url, {
      customHeaders: { "x-dropsite-origin-secret": originSecret },
      readTimeout: Duration.seconds(60),
    });
    const securityHeaders = new cloudfront.ResponseHeadersPolicy(
      this,
      "SecurityHeaders",
      {
        securityHeadersBehavior: {
          contentTypeOptions: { override: false },
          referrerPolicy: {
            referrerPolicy:
              cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
            override: false,
          },
          strictTransportSecurity: {
            accessControlMaxAge: Duration.seconds(31_536_000),
            override: false,
          },
        },
      },
    );
    const viewerFunction = (fn: cloudfront.Function) => ({
      function: fn,
      eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
    });
    const passThrough = {
      origin: apiOrigin,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy:
        cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: securityHeaders,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      // AI answers are streamed, and must reach the page piece by piece.
      compress: false,
    };

    const sitesCertificate = new acm.Certificate(this, "SitesCertificate", {
      domainName: `*.${appsDomain}`,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    const sites = new cloudfront.Distribution(this, "SitesDistribution", {
      domainNames: [`*.${appsDomain}`],
      certificate: sitesCertificate,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        // Referred to as imported, so CDK adds no grant of the whole bucket:
        // the policy below grants reads of `sites/*` alone.
        origin: origins.S3BucketOrigin.withOriginAccessControl(
          s3.Bucket.fromBucketAttributes(this, "Served", {
            bucketArn: bucket.bucketArn,
            bucketRegionalDomainName: bucket.bucketRegionalDomainName,
          }),
        ),
        // Every method reaches the function, which answers 405.
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: new cloudfront.CachePolicy(this, "SiteFiles", {
          minTtl: Duration.seconds(0),
          defaultTtl: Duration.seconds(0),
          maxTtl: Duration.days(365),
          headerBehavior: cloudfront.CacheHeaderBehavior.allowList(
            "x-dropsite-visibility",
          ),
          enableAcceptEncodingGzip: true,
          enableAcceptEncodingBrotli: true,
        }),
        originRequestPolicy: new cloudfront.OriginRequestPolicy(
          this,
          "NotFoundContext",
          {
            headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
              "x-dropsite-path",
              "x-dropsite-query",
            ),
          },
        ),
        responseHeadersPolicy: securityHeaders,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        functionAssociations: [
          viewerFunction(viewerRequest),
          {
            function: viewerResponse,
            eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE,
          },
        ],
        edgeLambdas: [
          {
            functionVersion: notFound.currentVersion,
            eventType: cloudfront.LambdaEdgeEventType.ORIGIN_RESPONSE,
          },
        ],
      },
      additionalBehaviors: {
        "/_ds/*": {
          ...passThrough,
          functionAssociations: [viewerFunction(viewerRequest)],
        },
      },
    });
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        principals: [new iam.ServicePrincipal("cloudfront.amazonaws.com")],
        resources: [bucket.arnForObjects("sites/*")],
        conditions: {
          StringEquals: { "AWS:SourceArn": sites.distributionArn },
        },
      }),
    );

    // Validated by a CNAME added at the provider of the API host's domain.
    const apiCertificate = new acm.Certificate(this, "ApiCertificate", {
      domainName: apiHost,
      validation: acm.CertificateValidation.fromDns(),
    });
    const apiDistribution = new cloudfront.Distribution(
      this,
      "ApiDistribution",
      {
        domainNames: [apiHost],
        certificate: apiCertificate,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        defaultBehavior: {
          ...passThrough,
          functionAssociations: [viewerFunction(apiViewerRequest)],
        },
      },
    );

    const wildcard = {
      zone,
      recordName: "*",
      target: route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(sites),
      ),
    };
    new route53.ARecord(this, "SitesA", wildcard);
    new route53.AaaaRecord(this, "SitesAaaa", wildcard);

    new budgets.CfnBudget(this, "Budget", {
      budget: {
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: 10, unit: "USD" },
      },
      notificationsWithSubscribers: [5, 10].map((threshold) => ({
        notification: {
          notificationType: "ACTUAL",
          comparisonOperator: "GREATER_THAN",
          threshold,
          thresholdType: "ABSOLUTE_VALUE",
        },
        subscribers: [
          { subscriptionType: "EMAIL", address: props.budgetEmail },
        ],
      })),
    });

    // The database allowance running out shows as 503s.
    const alarms = new sns.Topic(this, "Alarms");
    alarms.addSubscription(
      new subscriptions.EmailSubscription(props.budgetEmail),
    );
    new cloudwatch.Alarm(this, "Unavailable", {
      metric: new logs.MetricFilter(this, "UnavailableFilter", {
        logGroup: apiLogs,
        filterPattern: logs.FilterPattern.literal('"dependency_unavailable"'),
        metricNamespace: "dropsite",
        metricName: "DependencyUnavailable",
      }).metric({ statistic: "Sum", period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new actions.SnsAction(alarms));

    const output = (name: string, value: string) =>
      new CfnOutput(this, name, { value });
    output("BucketName", bucket.bucketName);
    output("KeyValueStoreArn", store.keyValueStoreArn);
    output("ApiDistributionDomain", apiDistribution.distributionDomainName);
    output("ApiFunctionName", api.functionName);
    output("ApiUrl", `https://${apiHost}`);
    output("SitesUrl", `https://<name>.${appsDomain}`);
  }

  /**
   * What `model` needs a grant on: the model itself, or, for a
   * cross-region inference profile such as `us.amazon.nova-micro-v1:0`, the
   * profile and the model in the regions it routes to.
   */
  private modelArns(model: string): string[] {
    if (model.includes(":inference-profile/"))
      throw new Error(
        "Set DROPSITE_AI_MODEL to the inference profile's id, not its ARN.",
      );
    if (model.startsWith("arn:")) return [model];
    const foundation = (id: string, region: string) =>
      `arn:${this.partition}:bedrock:${region}::foundation-model/${id}`;
    const profile = /^(?:us|us-gov|eu|apac|au|ca|jp|global)\.(.+)$/.exec(model);
    if (!profile) return [foundation(model, this.region)];
    return [
      this.formatArn({
        service: "bedrock",
        resource: "inference-profile",
        resourceName: model,
      }),
      foundation(profile[1]!, "*"),
    ];
  }
}
