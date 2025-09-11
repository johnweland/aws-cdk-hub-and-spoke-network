#!/opt/homebrew/opt/node/bin/node
import * as cdk from "aws-cdk-lib";
import { CentralInspectionVPCStack } from "../lib/central-inspection-vpc-stack";
import { SpokeVPCStack } from "../lib/spoke-vpc-stack";

const app = new cdk.App();
new CentralInspectionVPCStack(app, "central-inspection-vpc", {
  org_id: "o-ev97i8376u",
  mgmt_account_id: "497746073272",
  ipam: {
    poolId: "ipam-pool-0fc589ec689e093bb",
    mask: 21,
  },
  subnet: {
    maxAzs: 2,
    mask: 24,
  },
});

new SpokeVPCStack(app, "workspaces-vpc", {
  accountName: "workspaces",
  hubAccountId: "334037273999",
  transitGatewayId: "tgw-04a6d661c1809caeb",
  ipam: {
    poolId: "ipam-pool-0fc589ec689e093bb",
    mask: 21,
  },
  subnet: {
    maxAzs: 2,
    mask: 22,
  },
});
