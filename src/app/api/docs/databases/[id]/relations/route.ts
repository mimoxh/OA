import type { NextRequest } from "next/server";
import { guardDatabaseApi, handleDatabaseError, jsonNoStore } from "@/lib/docs/database/http";
import { createRelationPair } from "@/lib/docs/database/server";

export async function POST(req: NextRequest, ctx: RouteContext<"/api/docs/databases/[id]/relations">) {
  const g = await guardDatabaseApi("docs:edit");
  if (!g.ok) return g.response;
  try {
    const { id } = await ctx.params;
    const body = (await req.json()) as {
      targetDatabaseId?: string;
      name?: string;
      pairedName?: string;
      limit?: string;
      pairedLimit?: string;
    };
    const validLimit = (x: unknown): x is "one" | "many" | undefined => x === undefined || x === "one" || x === "many";
    if (!validLimit(body.limit) || !validLimit(body.pairedLimit)) {
      return jsonNoStore({ error: "关联字段的数量上限无效" }, 400);
    }
    if (!body.targetDatabaseId || !body.name) {
      return jsonNoStore({ error: "请提供目标表格和关联字段名称" }, 400);
    }
    const created = await createRelationPair(g.user, id, {
      targetDatabaseId: body.targetDatabaseId,
      name: body.name,
      pairedName: body.pairedName,
      limit: body.limit,
      pairedLimit: body.pairedLimit,
    });
    return jsonNoStore(created, 201);
  } catch (e) {
    return handleDatabaseError(e);
  }
}
