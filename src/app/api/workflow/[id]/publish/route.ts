import type { NextRequest } from "next/server";
import { handle, readBody } from "@/app/api/workflow/_lib/rest";

/** 提交发布审批 { note? }。始终返回 202，由本人强确认后才提交 */
export const POST = (req: NextRequest, { params }: RouteContext<"/api/workflow/[id]/publish">) =>
  handle(req, "workflow_submit_version", async () => {
    const { note } = await readBody(req);
    return { workflowId: (await params).id, note };
  });
