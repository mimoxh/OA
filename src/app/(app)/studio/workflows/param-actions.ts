"use server";

import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { parseInput } from "@/lib/validate";
import { REF_ENTITIES } from "@/lib/workflow/editor/param-fields";
import { describeParamOptions, listParamOptions } from "@/lib/workflow/server/editor-options";

/** 参数选择器的数据。流程角色与数据范围由 editor-options.ts 检查 */
const workflowId = z.string().min(1).max(100);
const entity = z.enum(REF_ENTITIES);

const listSchema = z.object({ workflowId, entity, q: z.string().max(100), page: z.int().min(0).max(1000) });
export async function listParamOptionsAction(input: z.input<typeof listSchema>) {
  return runAction("workflow:view", (user) => {
    const { workflowId, ...query } = parseInput(listSchema, input);
    return listParamOptions(db, user.id, workflowId, query);
  });
}

const describeSchema = z.object({ workflowId, entity, ids: z.array(z.string().min(1).max(100)).max(200) });
export async function describeParamOptionsAction(input: z.input<typeof describeSchema>) {
  return runAction("workflow:view", (user) => {
    const { workflowId, ...query } = parseInput(describeSchema, input);
    return describeParamOptions(db, user.id, workflowId, query);
  });
}
