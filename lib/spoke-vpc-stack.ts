import { Stack, StackProps, Tags, CfnOutput, RemovalPolicy } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  CfnTransitGatewayAttachment,
  CfnRoute,
  FlowLogDestination,
  FlowLogTrafficType,
  IpAddresses,
  Subnet,
  SubnetType,
  Vpc,
  CfnFlowLog,
} from "aws-cdk-lib/aws-ec2";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import { Role, AccountPrincipal, PolicyStatement } from "aws-cdk-lib/aws-iam";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";

type Props = StackProps & {
  accountName: string;
  transitGatewayId: string;
  hubAccountId: string;
  ipam: { poolId: string; mask: number };
  subnet: { mask: number; maxAzs?: number };
  availabilityZones?: string[];
  logArchiveBucketArn?: string;
  tags?: { [key: string]: string };
};

export class SpokeVPCStack extends Stack {
  constructor(scope: Construct, id: string, props: Props) {
    super(scope, id, props);

    // ---- Global tags -------------------------------------------------------
    const defaultTags = {
      project: "networking",
      environment: "non-prod",
      owner: "enterprise-architecture",
      compliance: "nist-800-53-r5",
    };
    const mergedTags = { ...defaultTags, ...(props.tags ?? {}) };
    for (const [key, value] of Object.entries(mergedTags)) {
      if (!value) continue;
      if (key.startsWith("aws:")) continue; // reserved
      Tags.of(this).add(key, value.trim().toLowerCase());
    }

    // ---- VPC ---------------------------------------------------------------
    const vpc = new Vpc(this, "VPC", {
      ipAddresses: IpAddresses.awsIpamAllocation({
        ipv4IpamPoolId: props.ipam.poolId,
        ipv4NetmaskLength: props.ipam.mask,
      }),
      ...(props.availabilityZones
        ? { availabilityZones: props.availabilityZones }
        : { maxAzs: props.subnet.maxAzs ?? 1 }),
      subnetConfiguration: [
        {
          name: "egress",
          subnetType: SubnetType.PRIVATE_ISOLATED,
          cidrMask: props.subnet.mask,
        },
      ],
    });

    // after: const vpc = new Vpc(this, "VPC", { ... });
    enforceDefaultSgOutboundOnly(this, "DefaultSgBaseline", vpc);

    // Optional cosmetic Name tags per subnet
    vpc
      .selectSubnets({ subnetGroupName: "egress" })
      .subnets.forEach((subnet) => {
        Tags.of(subnet).add("Name", `spoke-egress-${subnet.availabilityZone}`);
      });

    // ---- Flow Logs → CloudWatch (7 days) -----------------------------------
    const vpcLogGroup = new LogGroup(this, "VPCFlowLogsLogGroup", {
      retention: RetentionDays.ONE_WEEK, // 7d in CWL
      removalPolicy: RemovalPolicy.DESTROY, // change to RETAIN if you prefer
    });

    const flowlogs = vpc.addFlowLog("FlowLogsCWL", {
      destination: FlowLogDestination.toCloudWatchLogs(vpcLogGroup),
      trafficType: FlowLogTrafficType.ALL,
    });

    // ---- Flow Logs → S3 (optional long-term) --------------------------------
    if (props.logArchiveBucketArn) {
      new CfnFlowLog(this, "VPCFlowLogsS3", {
        resourceId: vpc.vpcId,
        resourceType: "VPC",
        logDestinationType: "s3",
        logDestination: props.logArchiveBucketArn, // bucket ARN in Log Archive account
        trafficType: "ALL",
        maxAggregationInterval: 60,
        destinationOptions: {
          hiveCompatiblePartitions: false,
          perHourPartition: true,
        },
        // Note: S3 key prefix is controlled by the service; scope via bucket policy on the Log Archive side.
      });
    }

    // ---- TGW Attachment ----------------------------------------------------
    const tgwSubnets = vpc.selectSubnets({ subnetGroupName: "egress" }).subnets;

    const attachment = new CfnTransitGatewayAttachment(
      this,
      "TransitGatewayAttachment",
      {
        transitGatewayId: props.transitGatewayId,
        vpcId: vpc.vpcId,
        subnetIds: tgwSubnets.map((s) => s.subnetId),
        // No options required here; hub controls defaults and RTs.
      },
    );
    Tags.of(attachment).add("Name", `tgw-att-spoke-${Stack.of(this).region}`);

    // ---- Spoke subnet default route → TGW ----------------------------------
    tgwSubnets.forEach((subnet, i) => {
      const r = new CfnRoute(this, `SpokeDefaultToTgw${i}`, {
        routeTableId: (subnet as Subnet).routeTable.routeTableId,
        destinationCidrBlock: "0.0.0.0/0",
        transitGatewayId: props.transitGatewayId,
      });
      r.node.addDependency(attachment);
    });

    // Trust the hub account to assume this role; allow read-only VPC describe.
    const xacctReadRole = new Role(this, "TgwPlReadRole", {
      roleName: "TgwPlReadRole",
      assumedBy: new AccountPrincipal(props.hubAccountId),
    });
    xacctReadRole.addToPolicy(
      new PolicyStatement({
        actions: ["ec2:DescribeVpcs"],
        resources: ["*"],
      }),
    );

    // ---- Outputs ------------------------------------------------------------
    new CfnOutput(this, "VpcId", {
      value: vpc.vpcId,
      description: "Spoke VPC ID",
    });
    new CfnOutput(this, "VpcCidr", {
      value: vpc.vpcCidrBlock,
      description: "Spoke VPC CIDR",
    });
    new CfnOutput(this, "TransitGatewayAttachmentId", {
      value: attachment.ref,
      description: "TGW attachment ID",
    });
    new CfnOutput(this, "FlowLogsId", {
      value: flowlogs.flowLogId,
      description: "VPC Flow Logs (CWL) ID",
    });
    new CfnOutput(this, "VpcFlowLogGroupName", {
      value: vpcLogGroup.logGroupName,
      description: "VPC Flow Logs LogGroup",
    });

    // --- Forward TGW attachment state-change events to the HUB account's default bus
    const hubBusArn = `arn:aws:events:${Stack.of(this).region}:${props.hubAccountId}:event-bus/default`;
    const hubBus = events.EventBus.fromEventBusArn(
      this,
      "HubDefaultBus",
      hubBusArn,
    );

    const forward = new events.Rule(this, "ForwardTgwAttachEventsToHub", {
      eventPattern: {
        detailType: ["EC2 Transit Gateway VPC Attachment State Change"],
        detail: {
          transitGatewayId: [props.transitGatewayId],
          state: ["available", "deleted"],
        },
      },
    });

    // Target = HUB default bus (cross-account)
    forward.addTarget(new targets.EventBus(hubBus));
  }
}

function enforceDefaultSgOutboundOnly(scope: Construct, id: string, vpc: Vpc) {
  const groupId = vpc.vpcDefaultSecurityGroup;

  // --- Remove default self-referencing INGRESS (if present) ---
  new AwsCustomResource(scope, `${id}RevokeSelfIngress`, {
    policy: AwsCustomResourcePolicy.fromStatements([
      new PolicyStatement({
        actions: ["ec2:RevokeSecurityGroupIngress"],
        resources: ["*"],
      }),
    ]),
    onCreate: {
      service: "EC2",
      action: "revokeSecurityGroupIngress",
      parameters: {
        GroupId: groupId,
        IpPermissions: [
          {
            IpProtocol: "-1",
            UserIdGroupPairs: [{ GroupId: groupId }],
          },
        ],
      },
      // Don't fail if the rule isn't there
      physicalResourceId: PhysicalResourceId.of(`${groupId}:revoke-self`),
      ignoreErrorCodesMatching:
        "(InvalidPermission\\.NotFound|InvalidGroup\\.NotFound)",
    },
    onDelete: {
      // No-op (we don't want to recreate ingress on delete)
      service: "EC2",
      action: "revokeSecurityGroupIngress",
      parameters: {
        GroupId: groupId,
        IpPermissions: [
          {
            IpProtocol: "-1",
            UserIdGroupPairs: [{ GroupId: groupId }],
          },
        ],
      },
      // Also ignore on teardown
      ignoreErrorCodesMatching:
        "(InvalidPermission\\.NotFound|InvalidGroup\\.NotFound)",
    },
  });

  // --- Ensure IPv4 egress: all ---
  new AwsCustomResource(scope, `${id}AllowAllEgressIPv4`, {
    policy: AwsCustomResourcePolicy.fromStatements([
      new PolicyStatement({
        actions: [
          "ec2:AuthorizeSecurityGroupEgress",
          "ec2:RevokeSecurityGroupEgress",
        ],
        resources: ["*"],
      }),
    ]),
    onCreate: {
      service: "EC2",
      action: "authorizeSecurityGroupEgress",
      parameters: {
        GroupId: groupId,
        IpPermissions: [
          {
            IpProtocol: "-1",
            IpRanges: [
              { CidrIp: "0.0.0.0/0", Description: "allow all egress" },
            ],
          },
        ],
      },
      physicalResourceId: PhysicalResourceId.of(`${groupId}:egress-ipv4`),
      // Don’t fail if it already exists
      ignoreErrorCodesMatching:
        "(InvalidPermission\\.Duplicate|InvalidGroup\\.NotFound)",
    },
    onDelete: {
      service: "EC2",
      action: "revokeSecurityGroupEgress",
      parameters: {
        GroupId: groupId,
        IpPermissions: [
          {
            IpProtocol: "-1",
            IpRanges: [{ CidrIp: "0.0.0.0/0" }],
          },
        ],
      },
      // Be tolerant on teardown
      ignoreErrorCodesMatching:
        "(InvalidPermission\\.NotFound|InvalidGroup\\.NotFound)",
    },
  });

  // --- Ensure IPv6 egress: all (safe even if VPC has no IPv6) ---
  new AwsCustomResource(scope, `${id}AllowAllEgressIPv6`, {
    policy: AwsCustomResourcePolicy.fromStatements([
      new PolicyStatement({
        actions: [
          "ec2:AuthorizeSecurityGroupEgress",
          "ec2:RevokeSecurityGroupEgress",
        ],
        resources: ["*"],
      }),
    ]),
    onCreate: {
      service: "EC2",
      action: "authorizeSecurityGroupEgress",
      parameters: {
        GroupId: groupId,
        IpPermissions: [
          {
            IpProtocol: "-1",
            Ipv6Ranges: [
              { CidrIpv6: "::/0", Description: "allow all egress (IPv6)" },
            ],
          },
        ],
      },
      physicalResourceId: PhysicalResourceId.of(`${groupId}:egress-ipv6`),
      ignoreErrorCodesMatching:
        "(InvalidPermission\\.Duplicate|InvalidGroup\\.NotFound|InvalidParameterValue)",
    },
    onDelete: {
      service: "EC2",
      action: "revokeSecurityGroupEgress",
      parameters: {
        GroupId: groupId,
        IpPermissions: [
          {
            IpProtocol: "-1",
            Ipv6Ranges: [{ CidrIpv6: "::/0" }],
          },
        ],
      },
      ignoreErrorCodesMatching:
        "(InvalidPermission\\.NotFound|InvalidGroup\\.NotFound|InvalidParameterValue)",
    },
  });
}
