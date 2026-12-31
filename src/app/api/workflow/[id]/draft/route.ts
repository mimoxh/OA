import type { NextRequest } from "next/server";
import { handle, ifMatchRevision, readBody } from "@/app/api/workflow/_lib/rest";

/** 按补丁修改草稿 { ops }。必须带 If-Match；本人独占的草稿直接修改（200 与新 ETag），有其他成员的由本人确认（202） */
export const PATCH = (req: NextRequest, { params }: RouteContext<"/api/workflow/[id]/draft">) =>
  handle(req, "workflow_patch_draft", async () => {
    const baseRevision = ifMatchRevision(req);
    const { ops } = await readBody(req);
    return { workflowId: (await params).id, baseRevision, ops };
  });
