// 交付物版本列表（GET）与提交新版本（POST multipart：file + tableKind/tableRef/rowId/fieldId/note）
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { TABLE_KINDS, type TableKind } from "@/lib/base/core/types";
import { listDeliverableVersions, submitDeliverableVersion } from "@/lib/base/server/deliverables";
import { BaseError, type BaseUser } from "@/lib/base/server/source";
import { db } from "@/lib/db";
import { errJson, isSameOrigin, readUploadForm } from "@/lib/docs/upload-http";

function baseUser(user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>): BaseUser {
  return { id: user.id, name: user.name, departmentId: user.departmentId, dataScopes: user.dataScopes, permissions: user.permissions };
}

function errorResponse(e: unknown) {
  if (e instanceof BaseError) return errJson(e.message, e.status);
  console.error("[base] 交付物处理失败：", e);
  return errJson("处理失败，请稍后重试", 500);
}

function cellOf(input: { tableKind?: unknown; tableRef?: unknown; rowId?: unknown; fieldId?: unknown }) {
  const tableKind = String(input.tableKind ?? "");
  const tableRef = String(input.tableRef ?? "");
  const rowId = String(input.rowId ?? "");
  const fieldId = String(input.fieldId ?? "");
  if (!(TABLE_KINDS as readonly string[]).includes(tableKind) || !tableRef || !rowId || !fieldId) return null;
  return { tableKind: tableKind as TableKind, tableRef, rowId, fieldId };
}

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  const sp = req.nextUrl.searchParams;
  const cell = cellOf({ tableKind: sp.get("tableKind"), tableRef: sp.get("tableRef"), rowId: sp.get("rowId"), fieldId: sp.get("fieldId") });
  if (!cell) return errJson("参数不正确", 400);
  try {
    const r = await listDeliverableVersions({ client: db, user: baseUser(user), ...cell });
    return NextResponse.json(r);
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("非法请求来源", 403);
  const parsed = await readUploadForm(req);
  if (parsed instanceof NextResponse) return parsed;
  const cell = cellOf({
    tableKind: parsed.form.get("tableKind"),
    tableRef: parsed.form.get("tableRef"),
    rowId: parsed.form.get("rowId"),
    fieldId: parsed.form.get("fieldId"),
  });
  if (!cell) return errJson("参数不正确", 400);
  const note = parsed.form.get("note");
  try {
    const r = await submitDeliverableVersion({
      client: db,
      user: baseUser(user),
      ...cell,
      file: { name: parsed.file.name, bytes: parsed.bytes },
      note: typeof note === "string" ? note : null,
    });
    return NextResponse.json({ version: r.version, summary: r.summary });
  } catch (e) {
    return errorResponse(e);
  }
}
