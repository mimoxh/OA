import type { NextRequest } from "next/server";
import { handle } from "@/app/api/workflow/_lib/rest";

/** 校验草稿，逐条列出问题。不读请求体，不写数据 */
export const POST = (req: NextRequest, { params }: RouteContext<"/api/workflow/[id]/validate">) => handle(req, "workflow_validate_draft", async () => ({ workflowId: (await params).id }));
