# Hub & Spoke Networking CDK (TypeScript)

This CDK project defines the hub-and-spoke network foundation for our AWS environment. It automates:
-	Spoke VPC creation (IPAM-based CIDRs, egress subnets, TGW attachment).
-	Hub VPC configuration (central egress/NAT, TGW route table).
-	Transit Gateway integration (hub + spoke attachments, route table propagation).
-	VPC Flow Logs (CloudWatch + optional Log Archive S3).
-	Cross-account EventBridge forwarding (spokes → hub).
-	Prefix List synchronization Lambda (hub account: auto-updates managed prefix list when spokes attach/detach).

This serves as the network foundation for workloads (spokes) and central egress (hub).
Future inspection appliances (e.g., AWS Network Firewall) will slot in between hub private-egress and NAT.

## Project Structure

-	bin/ → entry point for CDK app.
-	lib/SpokeVPCStack.ts → spoke VPC definition.
-	lib/HubVPCStack.ts (if present) → hub VPC and TGW route table config.
-	src/lambdas/spoke-pl-sync.ts → Lambda to keep spoke CIDRs in sync with a central prefix list.
-	cdk.json → CDK configuration (entry point, context, env).
-	package.json → project dependencies.

## Deployment

### Prerequisites
- AWS CDK v2 installed (npm install -g aws-cdk).
-	Bootstrapped accounts (cdk bootstrap aws://ACCOUNT/REGION).
-	Proper Org and cross-account EventBridge permissions (hub bus policy allows PutEvents from Org).

### Commands
-	npm run build → compile TypeScript.
-	npm run watch → auto-compile on changes.
-	npm run test → run tests.
-	cdk synth → output CloudFormation template.
-	cdk diff → compare deployed vs local.
-	cdk deploy <StackName> → deploy a single stack.
-	cdk deploy --all → deploy all stacks.

## Runbook

### Spoke Onboarding
1.	Deploy SpokeVPCStack with props:
  -	transitGatewayId (hub TGW ID).
  -	hubAccountId (for EventBridge forwarding).
  -	ipam.poolId and mask.
  -	Optional logArchiveBucketArn.
2.	CDK creates:
  -	VPC with isolated egress subnets.
  -	TGW attachment.
  -	Default route → TGW.
  -	Flow logs → CloudWatch (+ optional S3).
  -	EventBridge rule → forwards TGW attach events to hub.

### Hub Processing
1.	Hub EventBridge receives TGW events from spokes.
2.	Rule triggers spoke-pl-sync Lambda:
  -	Queries TGW propagated routes for new/removed spoke attachments.
  -	Updates central Managed Prefix List (PL) with spoke CIDRs.
3.	Hub VPC route tables reference the PL, ensuring spoke-to-egress connectivity.

### Verification Steps
-	Check TGW attachments
``` bash
aws ec2 describe-transit-gateway-vpc-attachments \
--filters Name=transit-gateway-id,Values=<TGW_ID> \
--region <REGION>
```

-	Check prefix list entries
``` bash
aws ec2 get-managed-prefix-list-entries \
  --prefix-list-id <PL_ID> \
  --region <REGION>
```

-	Check Lambda logs

``` bash
aws logs tail /aws/lambda/<LambdaName> --since 15m --region <REGION>
```
- Connectivity test (from spoke EC2/CloudShell)
``` bash
curl -I https://example.com
```

### Security Group Baseline
- Default SGs in hub and spoke are modified to:
- No ingress.
- Allow all egress (0.0.0.0/0).
This supports outbound workloads (Workspaces, SFTP, Databricks, etc.) while keeping inbound closed by default.

### Future Enhancements
- Inspection (future): Add inspection subnets in the Hub VPC and deploy AWS Network Firewall. Update private-egress route tables to send 0.0.0.0/0 to the firewall endpoints (then on to NAT → IGW). Keep the prefix-list routes for spoke return symmetry.
- Firewall Manager: manage inspection policies/org compliance centrally.
- Expanded logging: VPC Flow Logs to central log archive (with partitioning).
- SSM Session Manager: prefer over SSH for instance access.
