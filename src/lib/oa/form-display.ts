import type { DbClient } from "@/lib/db";
import type { FormField } from "@/lib/services/approval";

/** 审批表单的展示内容：去掉空值，成员字段显示姓名。不依赖 next/* */
export async function formDisplay(client: DbClient, fields: FormField[], data: Record<string, unknown>): Promise<{ label: string; value: string }[]> {
  const userIds = fields.filter((f) => f.type === "user" && typeof data[f.name] === "string").map((f) => String(data[f.name]));
  const users = userIds.length ? await client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  return fields
    .filter((f) => data[f.name] !== undefined && data[f.name] !== null && data[f.name] !== "")
    .map((f) => ({ label: f.label, value: f.type === "user" ? (users.find((u) => u.id === data[f.name])?.name ?? String(data[f.name])) : String(data[f.name]) }));
}
