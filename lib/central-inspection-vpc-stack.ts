import {
  Stack,
  StackProps,
  Tags,
  CfnOutput,
  Duration,
  RemovalPolicy,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as path from "path";

import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import {
  PolicyStatement,
  Role,
  ServicePrincipal,
  ManagedPolicy,
} from "aws-cdk-lib/aws-iam";
import {
  CfnTransitGateway,
  CfnTransitGatewayVpcAttachment,
  CfnTransitGatewayRouteTable,
  CfnTransitGatewayRoute,
  CfnTransitGatewayRouteTableAssociation,
  CfnPrefixList,
  FlowLogDestination,
  FlowLogTrafficType,
  IpAddresses,
  SubnetType,
  Vpc,
  Subnet,
  CfnFlowLog,
} from "aws-cdk-lib/aws-ec2";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { CfnResourceShare } from "aws-cdk-lib/aws-ram";

import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { Runtime } from "aws-cdk-lib/aws-lambda";
import { Rule, CfnEventBusPolicy } from "aws-cdk-lib/aws-events";
import { LambdaFunction as LambdaTarget } from "aws-cdk-lib/aws-events-targets";

type Props = StackProps & {
  org_id?: string;
  mgmt_account_id?: string;

  /** Optional seed list; automation will add/remove on future spoke attach/detach */
  spokeCidrs?: string[];

  ipam: { poolId: string; mask: number };
  subnet: { maxAzs?: number; mask: number };
  availabilityZones?: string[];

  /** Optional destination for long-term logs in your Log Archive account */
  logArchiveBucketArn?: string; // e.g. arn:aws:s3:::org-log-archive-123456789012
  logArchivePrefix?: string; // e.g. "network/central/", defaults set below

  tags?: {
    project?: string | undefined;
    environment?: string | undefined;
    owner?: string | undefined;
    compliance?: string | undefined;
    [key: string]: string | undefined;
  };
};

export class CentralInspectionVPCStack extends Stack {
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
      if (key.startsWith("aws:")) continue;
      Tags.of(this).add(key, value.trim().toLowerCase());
    }

    const orgId = props.org_id || "unknown";
    const mgmtAccountId = props.mgmt_account_id || "unknown";
    const logPrefix = (props.logArchivePrefix ?? "central-inspection/").replace(
      /^\/+|\/+$/g,
      "",
    );
    // --- EventBridge: allow all accounts in the Org to PutEvents to this account's default bus
    if (props.org_id && props.org_id.length > 0) {
      new CfnEventBusPolicy(this, "AllowOrgPutEventsToDefaultBus", {
        statementId: "AllowOrgPutEvents",
        eventBusName: "default", // explicit; omit to also target default
        action: "events:PutEvents",
        principal: "*",
        condition: {
          key: "aws:PrincipalOrgID",
          type: "StringEquals",
          value: props.org_id,
        },
      });
    }

    // ---- VPC ---------------------------------------------------------------
    const vpc = new Vpc(this, "VPC", {
      ipAddresses: IpAddresses.awsIpamAllocation({
        ipv4IpamPoolId: props.ipam.poolId,
        ipv4NetmaskLength: props.ipam.mask,
        defaultSubnetIpv4NetmaskLength: props.ipam.mask,
      }),
      ...(props.availabilityZones
        ? { availabilityZones: props.availabilityZones }
        : { maxAzs: props.subnet.maxAzs ?? 1 }),
      subnetConfiguration: [
        {
          name: "central-egress",
          subnetType: SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: props.subnet.mask,
        },
        {
          name: "central-nat",
          subnetType: SubnetType.PUBLIC,
          cidrMask: props.subnet.mask,
        },
      ],
      restrictDefaultSecurityGroup: false,
    });

    // after: const vpc = new Vpc(this, "VPC", { ... });
    enforceDefaultSgOutboundOnly(this, "DefaultSgBaseline", vpc);

    vpc
      .selectSubnets({ subnetGroupName: "central-egress" })
      .subnets.forEach((s) => {
        Tags.of(s).add("Name", `central-egress-${s.availabilityZone}`);
        Tags.of(s).add("role", "private-egress");
      });
    vpc
      .selectSubnets({ subnetGroupName: "central-nat" })
      .subnets.forEach((s) => {
        Tags.of(s).add("Name", `central-nat-${s.availabilityZone}`);
        Tags.of(s).add("role", "public");
      });

    // ---- Flow Logs: VPC -> CloudWatch (7 days) ----------------------------
    const vpcLogGroup = new LogGroup(this, "VPCFlowLogsLogGroup", {
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY, // change to RETAIN if you prefer
    });

    const vpcFlowLogs = vpc.addFlowLog("VPCFlowLogsCWL", {
      destination: FlowLogDestination.toCloudWatchLogs(vpcLogGroup),
      trafficType: FlowLogTrafficType.ALL,
    });

    // ---- Flow Logs: VPC -> S3 (optional, long-term) -----------------------
    // NOTE: For cross-account S3, you must configure bucket policy in Log Archive account to allow delivery.
    if (props.logArchiveBucketArn) {
      new CfnFlowLog(this, "VPCFlowLogsS3", {
        resourceId: vpc.vpcId,
        resourceType: "VPC",
        trafficType: "ALL",
        logDestinationType: "s3",
        logDestination: props.logArchiveBucketArn, // bucket ARN
        logFormat: undefined, // use default format, or set a custom format string
        maxAggregationInterval: 60,
        destinationOptions: {
          hiveCompatiblePartitions: false,
          perHourPartition: true,
        },
        // S3 prefix is specified via logDestination + "logArchivePrefix" (AWS uses key prefix in bucket settings),
        // but CloudFormation for VPC Flow Logs doesn't take 'LogDestination' prefix separately.
        // We'll include the prefix as part of S3 bucket policy on the destination side.
      });
    }

    // ---- TGW + Route Table -------------------------------------------------
    const tgw = new CfnTransitGateway(this, "TransitGateway", {
      description: "Transit Gateway for Central Inspection Network",
      autoAcceptSharedAttachments: "enable",
      defaultRouteTableAssociation: "disable",
      defaultRouteTablePropagation: "disable",
      dnsSupport: "enable",
      vpnEcmpSupport: "enable",
    });
    Tags.of(tgw).add("Name", "central-inspection-tgw");

    const egressAtt = new CfnTransitGatewayVpcAttachment(
      this,
      "EgressAttachment",
      {
        transitGatewayId: tgw.ref,
        vpcId: vpc.vpcId,
        subnetIds: vpc
          .selectSubnets({ subnetGroupName: "central-egress" })
          .subnets.map((s) => s.subnetId),
        options: { ApplianceModeSupport: "enable", DnsSupport: "enable" },
      },
    );
    Tags.of(egressAtt).add("Name", `tgw-att-egress-${Stack.of(this).region}`);

    const transitRt = new CfnTransitGatewayRouteTable(this, "TransitRt", {
      transitGatewayId: tgw.ref,
    });
    Tags.of(transitRt).add("Name", "tgw-rt-central-egress");

    new CfnTransitGatewayRouteTableAssociation(this, "AssocEgress", {
      transitGatewayAttachmentId: egressAtt.ref,
      transitGatewayRouteTableId: transitRt.ref,
    }).node.addDependency(egressAtt);

    new CfnTransitGatewayRoute(this, "TransitDefaultToEgress", {
      transitGatewayRouteTableId: transitRt.ref,
      destinationCidrBlock: "0.0.0.0/0",
      transitGatewayAttachmentId: egressAtt.ref,
    }).node.addDependency(egressAtt);

    // ---- Make our RT the TGW defaults (and UNSET on delete) ---------------
    const setUnsetDefaults = new AwsCustomResource(
      this,
      "SetUnsetTgwDefaults",
      {
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            actions: [
              "ec2:ModifyTransitGateway",
              "ec2:DescribeTransitGateways",
            ],
            resources: ["*"],
          }),
        ]),
        onCreate: {
          service: "EC2",
          action: "modifyTransitGateway",
          parameters: {
            TransitGatewayId: tgw.ref,
            Options: {
              DefaultRouteTableAssociation: "enable",
              AssociationDefaultRouteTableId: transitRt.ref,
              DefaultRouteTablePropagation: "enable",
              PropagationDefaultRouteTableId: transitRt.ref,
            },
          },
          physicalResourceId: PhysicalResourceId.of(
            `tgw-defaults-${transitRt.ref}`,
          ),
        },
        onUpdate: {
          service: "EC2",
          action: "modifyTransitGateway",
          parameters: {
            TransitGatewayId: tgw.ref,
            Options: {
              DefaultRouteTableAssociation: "enable",
              AssociationDefaultRouteTableId: transitRt.ref,
              DefaultRouteTablePropagation: "enable",
              PropagationDefaultRouteTableId: transitRt.ref,
            },
          },
          physicalResourceId: PhysicalResourceId.of(
            `tgw-defaults-${transitRt.ref}`,
          ),
        },
        onDelete: {
          service: "EC2",
          action: "modifyTransitGateway",
          parameters: {
            TransitGatewayId: tgw.ref,
            Options: {
              DefaultRouteTableAssociation: "disable",
              DefaultRouteTablePropagation: "disable",
            },
          },
        },
      },
    );
    setUnsetDefaults.node.addDependency(transitRt);

    // ---- Spoke routing via Managed Prefix List -----------------------------
    const pl = new CfnPrefixList(this, "SpokesPrefixList", {
      addressFamily: "IPv4",
      prefixListName: "spokes-cidrs",
      maxEntries: Math.max(20, (props.spokeCidrs?.length ?? 0) + 20), // headroom
      entries: (props.spokeCidrs ?? []).map((cidr) => ({ cidr })),
    });

    // Private-egress RTs → PL → TGW
    vpc
      .selectSubnets({ subnetGroupName: "central-egress" })
      .subnets.forEach((s, i) => {
        const r = this.upsertRoute(`PrivEgressToPL${i}`, {
          routeTableId: (s as Subnet).routeTable.routeTableId,
          destinationPrefixListId: pl.attrPrefixListId,
          transitGatewayId: tgw.ref,
        });
        r.node.addDependency(pl); // PL must exist
        r.node.addDependency(tgw); // TGW must exist ✅
      });

    // Public (NAT) RTs → PL → TGW (return path)
    vpc.publicSubnets.forEach((s, i) => {
      const r = this.upsertRoute(`PublicToPL${i}`, {
        routeTableId: (s as Subnet).routeTable.routeTableId,
        destinationPrefixListId: pl.attrPrefixListId,
        transitGatewayId: tgw.ref,
      });
      r.node.addDependency(pl);
      r.node.addDependency(tgw); // ✅
    });

    // ---- Flow Logs: TGW -> CloudWatch (7 days) ----------------------------
    // For CWL destination via CfnFlowLog you must supply a role that allows logs:CreateLogStream/PutLogEvents
    const tgwLogGroup = new LogGroup(this, "TGWFlowLogsLogGroup", {
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const tgwLogsRole = new Role(this, "TGWFlowLogsRole", {
      assumedBy: new ServicePrincipal("vpc-flow-logs.amazonaws.com"),
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AmazonAPIGatewayPushToCloudWatchLogs",
        ), // includes CreateLogStream/PutLogEvents
      ],
    });
    // tighten perms to this log group
    tgwLogsRole.addToPolicy(
      new PolicyStatement({
        actions: [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogGroups",
          "logs:DescribeLogStreams",
          "logs:CreateLogGroup",
        ],
        resources: [tgwLogGroup.logGroupArn, `${tgwLogGroup.logGroupArn}:*`],
      }),
    );

    new CfnFlowLog(this, "TGWFlowLogsCWL", {
      resourceId: tgw.ref,
      resourceType: "TransitGateway",
      logDestinationType: "cloud-watch-logs",
      logGroupName: tgwLogGroup.logGroupName,
      deliverLogsPermissionArn: tgwLogsRole.roleArn,
      maxAggregationInterval: 60,
    });

    // ---- Flow Logs: VPC -> S3 & TGW -> S3 (optional, long-term) -----------------------
    if (props.logArchiveBucketArn) {
      new CfnFlowLog(this, "VPCFlowLogsS3", {
        resourceId: vpc.vpcId,
        resourceType: "VPC",
        logDestinationType: "s3",
        logDestination: props.logArchiveBucketArn, // arn:aws:s3:::your-log-archive-bucket
        trafficType: "ALL", // valid for VPC (not valid for TGW)
        maxAggregationInterval: 60,
        destinationOptions: {
          hiveCompatiblePartitions: false,
          perHourPartition: true,
        },
        // logFormat: '...' // (optional) keep default unless you need custom fields
      });
      new CfnFlowLog(this, "TGWFlowLogsS3", {
        resourceId: tgw.ref,
        resourceType: "TransitGateway",
        logDestinationType: "s3",
        logDestination: props.logArchiveBucketArn!,
        maxAggregationInterval: 60,
        destinationOptions: {
          hiveCompatiblePartitions: false,
          perHourPartition: true,
        },
      });
    }

    // ---- Automation: keep PL in sync with TGW attach/detach ----------------
    const syncFn = new NodejsFunction(this, "SpokePlSyncFn", {
      entry: path.join(__dirname, "../src/lambdas/spoke-pl-sync.ts"),
      handler: "handler",
      runtime: Runtime.NODEJS_22_X,
      bundling: {
        minify: true,
        target: "node22",
        sourceMap: true,
        externalModules: [], // bundle @aws-sdk/*
      },
      environment: {
        TGW_ID: tgw.ref,
        PREFIX_LIST_ID: pl.attrPrefixListId,
        SPOKE_ROLE_NAME: "TgwPlReadRole",
      },
      timeout: Duration.seconds(30),
    });
    syncFn.addToRolePolicy(
      new PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: ["arn:aws:iam::*:role/TgwPlReadRole"], // any spoke account
      }),
    );

    syncFn.addToRolePolicy(
      new PolicyStatement({
        actions: [
          "ec2:DescribeTransitGatewayAttachments",
          "ec2:DescribeVpcs",
          "ec2:GetManagedPrefixListEntries",
          "ec2:ModifyManagedPrefixList",
          "ec2:DescribeManagedPrefixLists",
          "ec2:DescribeTransitGateways",
          "ec2:SearchTransitGatewayRoutes",
        ],
        resources: ["*"],
      }),
    );

    const rule = new Rule(this, "SpokePlSyncRule", {
      eventPattern: {
        detailType: ["EC2 Transit Gateway VPC Attachment State Change"],
        detail: {
          transitGatewayId: [tgw.ref],
          state: ["available", "deleted"],
        },
      },
    });
    rule.addTarget(new LambdaTarget(syncFn));

    // ---- RAM share (optional) ----------------------------------------------
    if (props.org_id?.length && props.mgmt_account_id?.length) {
      const tgwArn = `arn:aws:ec2:${Stack.of(this).region}:${Stack.of(this).account}:transit-gateway/${tgw.ref}`;
      const orgArn = `arn:aws:organizations::${mgmtAccountId}:organization/${orgId}`;
      new CfnResourceShare(this, "TgwShare", {
        name: "Share-TransitGateway",
        allowExternalPrincipals: false,
        resourceArns: [tgwArn],
        principals: [orgArn],
      });
    }

    // ---- Outputs ------------------------------------------------------------
    new CfnOutput(this, "VpcId", {
      value: vpc.vpcId,
      description: "Central Egress VPC",
    });
    new CfnOutput(this, "FlowLogsId", {
      value: vpcFlowLogs.flowLogId,
      description: "Central VPC Flow Logs (CWL) ID",
    });
    new CfnOutput(this, "TgwId", {
      value: tgw.ref,
      description: "Transit Gateway ID",
    });
    new CfnOutput(this, "TgwRouteTableId", {
      value: transitRt.ref,
      description: "TGW Route Table ID",
    });
    new CfnOutput(this, "EgressAttachmentId", {
      value: egressAtt.ref,
      description: "TGW Egress Attachment ID",
    });
    new CfnOutput(this, "SpokesPrefixListId", {
      value: pl.attrPrefixListId,
      description: "Managed Prefix List ID for spokes",
    });
    new CfnOutput(this, "VpcFlowLogGroupName", {
      value: vpcLogGroup.logGroupName,
      description: "VPC Flow Logs LogGroup",
    });
    new CfnOutput(this, "TgwFlowLogGroupName", {
      value: tgwLogGroup.logGroupName,
      description: "TGW Flow Logs LogGroup",
    });
  }

  /** Idempotent route upsert (create/replace on deploy; tolerant delete) */
  private upsertRoute(
    id: string,
    params: {
      routeTableId: string;
      destinationCidrBlock?: string;
      destinationPrefixListId?: string;
      transitGatewayId?: string;
      natGatewayId?: string;
      gatewayId?: string;
    },
  ) {
    const key = `${params.routeTableId}:${params.destinationCidrBlock ?? params.destinationPrefixListId}`;

    // Map to AWS SDK/CFN parameter casing
    const toApiParams = () => {
      const p: any = {
        RouteTableId: params.routeTableId,
      };
      if (params.destinationCidrBlock) {
        p.DestinationCidrBlock = params.destinationCidrBlock;
      }
      if (params.destinationPrefixListId) {
        p.DestinationPrefixListId = params.destinationPrefixListId;
      }
      if (params.transitGatewayId) p.TransitGatewayId = params.transitGatewayId;
      if (params.natGatewayId) p.NatGatewayId = params.natGatewayId;
      if (params.gatewayId) p.GatewayId = params.gatewayId;
      return p;
    };

    const apiParams = toApiParams();

    return new AwsCustomResource(this, id, {
      policy: AwsCustomResourcePolicy.fromStatements([
        new PolicyStatement({
          actions: ["ec2:CreateRoute", "ec2:ReplaceRoute", "ec2:DeleteRoute"],
          resources: ["*"],
        }),
      ]),

      onCreate: {
        service: "EC2",
        action: "createRoute",
        parameters: apiParams, // ✅ PascalCase keys
        physicalResourceId: PhysicalResourceId.of(key),
        ignoreErrorCodesMatching: "RouteAlreadyExists",
      },

      onUpdate: {
        service: "EC2",
        action: "replaceRoute",
        parameters: apiParams, // ✅ PascalCase keys
        physicalResourceId: PhysicalResourceId.of(key),
      },

      onDelete: {
        service: "EC2",
        action: "deleteRoute",
        parameters: {
          RouteTableId: apiParams.RouteTableId,
          DestinationCidrBlock: apiParams.DestinationCidrBlock,
          DestinationPrefixListId: apiParams.DestinationPrefixListId,
        },
        // Be generous on teardown ordering/races
        ignoreErrorCodesMatching:
          "(InvalidRoute\\.|InvalidRouteTableID\\.|InvalidPrefixListId\\.|InvalidParameterValue)",
      },
    });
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
