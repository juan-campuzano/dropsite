import { CfnOutput, Fn, Stack, type StackProps } from "aws-cdk-lib";
import * as route53 from "aws-cdk-lib/aws-route53";
import type { Construct } from "constructs";

/** The zone of the apps domain, delegated to from the parent's DNS provider. */
export class DnsStack extends Stack {
  readonly zone: route53.PublicHostedZone;

  constructor(
    scope: Construct,
    id: string,
    props: StackProps & { appsDomain: string },
  ) {
    super(scope, id, props);
    this.zone = new route53.PublicHostedZone(this, "Zone", {
      zoneName: props.appsDomain,
    });
    new CfnOutput(this, "NameServers", {
      description: "Add these as NS records for the apps domain",
      value: Fn.join(", ", this.zone.hostedZoneNameServers!),
    });
  }
}
