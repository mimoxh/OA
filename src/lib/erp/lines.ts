/** 采购单与销售单共用的输入校验 */
import { z } from "zod";
import type { Tx } from "@/lib/db";

export const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `内容不能超过 ${max} 个字`)
    .nullish()
    .transform((v) => v || null);

export const money = (label: string) =>
  z.number({ error: `${label}必须是数字` }).min(0, `${label}不能为负数`).max(1e10, `${label}过大`);

const quantity = z.number({ error: "数量必须是数字" }).int("数量必须为整数").positive("数量必须大于 0").max(1e7, "数量过大");

export const linesSchema = <P extends z.ZodType>(price: P) =>
  z
    .array(z.object({ productId: z.string().min(1, "请为每一行选择产品"), quantity, price }))
    .min(1, "请至少添加一行明细")
    .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, "明细中有重复的产品，请合并为一行");

export async function assertProducts(tx: Tx, ids: string[]) {
  const found = await tx.product.count({ where: { id: { in: ids } } });
  if (found !== new Set(ids).size) throw new Error("明细中有不存在的产品");
}
