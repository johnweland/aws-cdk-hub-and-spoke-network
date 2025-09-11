// src/lambdas/spoke-pl-sync.ts
import {
  EC2Client,
  DescribeManagedPrefixListsCommand,
  GetManagedPrefixListEntriesCommand,
  ModifyManagedPrefixListCommand,
  DescribeTransitGatewaysCommand,
  DescribeTransitGatewayAttachmentsCommand,
  SearchTransitGatewayRoutesCommand,
  TransitGatewayRoute,
} from "@aws-sdk/client-ec2";

const TGW_ID = process.env.TGW_ID!;
const PREFIX_LIST_ID = process.env.PREFIX_LIST_ID!;

if (!TGW_ID || !PREFIX_LIST_ID) {
  throw new Error("Missing env: TGW_ID and PREFIX_LIST_ID are required");
}

const ec2 = new EC2Client({});

/** Small helper to log with request id context */
function log(
  ctx: any,
  level: "INFO" | "WARN" | "ERROR",
  msg: string,
  extra?: any,
) {
  const base = { level, msg };
  console.log(JSON.stringify({ ...base, rid: ctx?.requestId, ...extra }));
}

/** Get the TGW’s propagation default route table id (your CDK sets it to your custom RT) */
async function getTgwRtId(): Promise<string> {
  const d = await ec2.send(
    new DescribeTransitGatewaysCommand({ TransitGatewayIds: [TGW_ID] }),
  );
  const rtId =
    d.TransitGateways?.[0]?.Options?.PropagationDefaultRouteTableId ??
    d.TransitGateways?.[0]?.Options?.AssociationDefaultRouteTableId;
  if (!rtId) throw new Error("Could not determine TGW route table id");
  return rtId;
}

/** Best-effort extraction/lookup of the TGW attachment id from the event */
async function resolveAttachmentId(detail: any): Promise<string> {
  // 1) Prefer explicit id if present
  if (detail?.transitGatewayAttachmentId)
    return detail.transitGatewayAttachmentId;

  // 2) If we have a VPC id, try finding the attachment by (TGW, VPC)
  const vpcId =
    detail?.resourceId ||
    detail?.vpcId ||
    detail?.requestParameters?.CreateTransitGatewayVpcAttachmentRequest?.VpcId;

  if (vpcId) {
    const resp = await ec2.send(
      new DescribeTransitGatewayAttachmentsCommand({
        Filters: [
          { Name: "transit-gateway-id", Values: [TGW_ID] },
          { Name: "resource-type", Values: ["vpc"] },
          { Name: "resource-id", Values: [vpcId] },
          {
            Name: "state",
            Values: ["available", "pending", "pendingAcceptance"],
          },
        ],
      }),
    );
    const att = resp.TransitGatewayAttachments?.[0];
    if (att?.TransitGatewayAttachmentId) return att.TransitGatewayAttachmentId;
  }

  // 3) As a last resort, if caller provided an attachment id in some other field
  if (detail?.requestParameters?.TransitGatewayAttachmentId) {
    return detail.requestParameters.TransitGatewayAttachmentId;
  }

  throw new Error("Could not resolve transitGatewayAttachmentId from event");
}

/** Retrieve all propagated destination CIDRs for a given attachment in the TGW RT */
async function getPropagatedCidrsForAttachment(
  tgwRtId: string,
  attachmentId: string,
): Promise<string[]> {
  const cidrs = new Set<string>();
  let nextToken: string | undefined = undefined;

  do {
    // NOTE: TS types for SearchTransitGatewayRoutesInput don’t expose NextToken yet.
    // We cast the input to `any` so we can pass it until the SDK catches up.
    const input: any = {
      TransitGatewayRouteTableId: tgwRtId,
      Filters: [
        { Name: "state", Values: ["active"] },
        { Name: "type", Values: ["propagated"] },
      ],
      MaxResults: 100,
    };
    if (nextToken) input.NextToken = nextToken;

    const page = await ec2.send(
      new SearchTransitGatewayRoutesCommand(input as any),
    );

    (page.Routes ?? []).forEach((r: TransitGatewayRoute) => {
      const attached = (r.TransitGatewayAttachments ?? []).some(
        (a) => a.TransitGatewayAttachmentId === attachmentId,
      );
      if (attached && r.DestinationCidrBlock) {
        cidrs.add(r.DestinationCidrBlock);
      }
    });

    // Same deal: NextToken is present at runtime but not in the v3 types yet.
    nextToken =
      (page as any).AdditionalRoutesAvailable && (page as any).NextToken
        ? (page as any).NextToken
        : undefined;
  } while (nextToken);

  return [...cidrs];
}

/** Fetch current PL version */
async function getPlVersion(plId: string): Promise<number> {
  const d = await ec2.send(
    new DescribeManagedPrefixListsCommand({ PrefixListIds: [plId] }),
  );
  const v = d.PrefixLists?.[0]?.Version;
  if (typeof v !== "number") throw new Error("Prefix list version not found");
  return v;
}

/** Fetch current PL entries (for diffing) */
async function getPlEntries(plId: string): Promise<Set<string>> {
  const got = new Set<string>();
  let nextToken: string | undefined = undefined;

  do {
    const input: any = {
      PrefixListId: plId,
      MaxResults: 100,
    };
    if (nextToken) input.NextToken = nextToken;

    const resp = await ec2.send(
      new GetManagedPrefixListEntriesCommand(input as any),
    );
    (resp.Entries ?? []).forEach((e: any) => e.Cidr && got.add(e.Cidr));
    nextToken = (resp as any).NextToken;
  } while (nextToken);

  return got;
}

/** Modify PL with version + small retry if version mismatch occurs */
async function modifyPlWithRetry(
  plId: string,
  addCidrs: string[],
  removeCidrs: string[],
  attempts = 3,
): Promise<void> {
  const addEntries = addCidrs.map((cidr) => ({ Cidr: cidr }));
  const removeEntries = removeCidrs.map((cidr) => ({ Cidr: cidr }));

  for (let i = 0; i < attempts; i++) {
    const currentVersion = await getPlVersion(plId);
    try {
      await ec2.send(
        new ModifyManagedPrefixListCommand({
          PrefixListId: plId,
          CurrentVersion: currentVersion, // REQUIRED
          AddEntries: addEntries.length ? addEntries : undefined,
          RemoveEntries: removeEntries.length ? removeEntries : undefined,
        }),
      );
      return; // success
    } catch (e: any) {
      const msg = String(e?.message || e?.toString?.() || "");
      if (
        e?.name === "PrefixListVersionMismatch" ||
        /VersionMismatch/i.test(msg)
      ) {
        // concurrent writer; loop and retry
        continue;
      }
      throw e;
    }
  }
  throw new Error("Failed to modify prefix list after retries");
}

export const handler = async (event: any, context: any) => {
  log(context, "INFO", "Received event", event);

  const detail = event?.detail ?? {};
  const state = (detail?.state ?? "").toLowerCase();

  // Ignore non-add/remove states
  if (!["available", "deleted"].includes(state)) {
    log(context, "INFO", "Ignoring state", { state });
    return;
  }

  // Ensure the event is for our TGW
  const tgwFromEvent = detail?.transitGatewayId;
  if (tgwFromEvent && tgwFromEvent !== TGW_ID) {
    log(context, "INFO", "Ignoring event for different TGW", {
      tgwFromEvent,
      expected: TGW_ID,
    });
    return;
  }

  // Identify attachment id
  const attachmentId = await resolveAttachmentId(detail);
  log(context, "INFO", "Resolved attachment", { attachmentId });

  // Find the TGW route table to search (your CDK set this as default propagation RT)
  const tgwRtId = await getTgwRtId();
  log(context, "INFO", "Using TGW RT", { tgwRtId });

  // Pull propagated CIDRs for this attachment
  const attachmentCidrs = await getPropagatedCidrsForAttachment(
    tgwRtId,
    attachmentId,
  );
  log(context, "INFO", "Propagated CIDRs for attachment", {
    count: attachmentCidrs.length,
    attachmentCidrs,
  });

  // If nothing is propagated yet (race), do nothing; EventBridge will deliver more events on later state changes
  if (attachmentCidrs.length === 0) {
    log(
      context,
      "WARN",
      "No propagated CIDRs found; skipping update (likely race)",
    );
    return;
  }

  // Current PL set
  const current = await getPlEntries(PREFIX_LIST_ID);
  log(context, "INFO", "Current PL entries", { count: current.size });

  // Compute add/remove
  const toAdd: string[] = [];
  const toRemove: string[] = [];

  if (state === "available") {
    for (const cidr of attachmentCidrs) {
      if (!current.has(cidr)) toAdd.push(cidr);
    }
  } else if (state === "deleted") {
    for (const cidr of attachmentCidrs) {
      if (current.has(cidr)) toRemove.push(cidr);
    }
  }

  if (toAdd.length === 0 && toRemove.length === 0) {
    log(context, "INFO", "No PL changes needed");
    return;
  }

  log(context, "INFO", "Applying PL delta", { add: toAdd, remove: toRemove });
  await modifyPlWithRetry(PREFIX_LIST_ID, toAdd, toRemove);
  log(context, "INFO", "PL updated OK");
};
