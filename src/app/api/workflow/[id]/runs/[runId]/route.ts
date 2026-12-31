import type { NextRequest } from "next/server";
import { handle } from "@/app/api/workflow/_lib/rest";

/** 运行详情。?nodeRunId= 时带上那次节点执行的输入输出，只有发起人与运行身份本人能看，其他人 403 */
export const GET = (req: NextRequest, { params }: RouteContext<"/api/workflow/[id]/runs/[runId]">) =>
  handle(req, "workflow_get_run", async () => {
    const { id, runId } = await params;
    return { workflowId: id, runId, nodeRunId: req.nextUrl.searchParams.get("nodeRunId") ?? undefined };
  });
