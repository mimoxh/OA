import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { listBridgeTasks } from "@/lib/orca/bridge-tasks";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { requestSearchParams } from "@/lib/url/query";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    return Response.json(await listBridgeTasks(db, node, requestSearchParams(req)), { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
