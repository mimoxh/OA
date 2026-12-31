import type { NextRequest } from "next/server";
import { handle, query, readBody } from "@/app/api/workflow/_lib/rest";

/** 可见的流程列表：?q= &status= &page= */
export const GET = (req: NextRequest) => handle(req, "workflow_list", async () => query(req));

/** 新建空草稿 { name, description? }。必须带 Idempotency-Key；由本人确认后才创建，返回 202 */
export const POST = (req: NextRequest) => handle(req, "workflow_create_draft", () => readBody(req), { keyRequired: true });
