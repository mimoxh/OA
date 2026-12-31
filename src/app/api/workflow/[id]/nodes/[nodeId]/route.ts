import type { NextRequest } from "next/server";
import { handle } from "@/app/api/workflow/_lib/rest";

/** 一个节点的完整配置（凭据已遮蔽） */
export const GET = (req: NextRequest, { params }: RouteContext<"/api/workflow/[id]/nodes/[nodeId]">) =>
  handle(
    req,
    "workflow_get_node",
    async () => {
      const { id, nodeId } = await params;
      return { workflowId: id, nodeId };
    },
    { missing: true },
  );
