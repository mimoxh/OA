"use server";

import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { parseInput } from "@/lib/validate";
import { createWebhook, deleteWebhook, listWebhooks, renameWebhook, rotateWebhookSecret, setWebhookEnabled } from "@/lib/workflow/server/webhooks";

/** 登录与 workflow:view 由 runAction 检查；流程的查看、发布与启停权限由 webhooks.ts 检查，口径与触发器相同 */
const id = z.string().min(1).max(100);

/** origin 为部署时设置的对外地址，没设时为 null，由页面用当前访问的地址 */
export async function listWorkflowWebhooksAction(workflowId: string) {
  return runAction("workflow:view", async (user) => ({
    items: await listWebhooks(db, user.id, parseInput(id, workflowId)),
    origin: process.env.OA_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || null,
  }));
}

const createSchema = z.object({ workflowId: id, name: z.string() });
/** 返回的签名密钥只有这一次能看到 */
export async function createWorkflowWebhookAction(input: z.input<typeof createSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(createSchema, input);
    return createWebhook(db, user.id, v.workflowId, { name: v.name });
  });
}

const refSchema = z.object({ workflowId: id, webhookId: id });
const renameSchema = refSchema.extend({ name: z.string() });
export async function renameWorkflowWebhookAction(input: z.input<typeof renameSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(renameSchema, input);
    await renameWebhook(db, user.id, v.workflowId, v.webhookId, v.name);
  });
}

/** 旧密钥立即失效；返回的新密钥只有这一次能看到 */
export async function rotateWorkflowWebhookSecretAction(input: z.input<typeof refSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(refSchema, input);
    return rotateWebhookSecret(db, user.id, v.workflowId, v.webhookId);
  });
}

const enabledSchema = refSchema.extend({ enabled: z.boolean() });
export async function setWorkflowWebhookEnabledAction(input: z.input<typeof enabledSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(enabledSchema, input);
    await setWebhookEnabled(db, user.id, v.workflowId, v.webhookId, v.enabled);
  });
}

export async function deleteWorkflowWebhookAction(input: z.input<typeof refSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(refSchema, input);
    await deleteWebhook(db, user.id, v.workflowId, v.webhookId);
  });
}
