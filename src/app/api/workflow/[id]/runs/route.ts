import type { NextRequest } from "next/server";
import { handle, query, readBody } from "@/app/api/workflow/_lib/rest";

type Context = RouteContext<"/api/workflow/[id]/runs">;

/** 运行记录：?status= &trigger= &from= &before= &cursor= &limit= */
export const GET = (req: NextRequest, { params }: Context) => handle(req, "workflow_list_runs", async () => ({ ...query(req), workflowId: (await params).id }));

/** 正式运行已发布的版本 { input? }。始终返回 202，由本人强确认后才运行 */
export const POST = (req: NextRequest, { params }: Context) =>
  handle(req, "workflow_start_run", async () => {
    const { input } = await readBody(req);
    return { workflowId: (await params).id, input };
  });
