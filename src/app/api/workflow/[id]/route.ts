import type { NextRequest } from "next/server";
import { handle } from "@/app/api/workflow/_lib/rest";

/** 流程摘要。ETag 是草稿修订号，修改草稿时作为 If-Match 带回 */
export const GET = (req: NextRequest, { params }: RouteContext<"/api/workflow/[id]">) => handle(req, "workflow_get_summary", async () => ({ workflowId: (await params).id }), { etag: true });
