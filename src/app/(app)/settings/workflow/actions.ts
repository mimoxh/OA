"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { parseInput } from "@/lib/validate";
import { createWorkflowConnection, deleteWorkflowConnection, setWorkflowConnectionEnabled, updateWorkflowConnection } from "@/lib/workflow/connect/connections";
import type { WorkflowConnectionInput } from "@/lib/workflow/connect/connections-shared";
import { createWorkflowMcpServer, deleteWorkflowMcpServer, setWorkflowMcpServerEnabled, setWorkflowMcpTool, testWorkflowMcpServer, updateWorkflowMcpServer } from "@/lib/workflow/connect/mcp-servers";
import type { McpEffect, WorkflowMcpServerInput } from "@/lib/workflow/connect/mcp-shared";

/** 表单内容由 connections.ts 与 mcp-servers.ts 校验，那里也会按数据库现值再查一次 workflow:manage */
const id = z.string().min(1).max(100);
const revalidate = () => revalidatePath("/settings/workflow");

export async function createWorkflowConnectionAction(input: WorkflowConnectionInput) {
  return runAction("workflow:manage", async (user) => {
    await createWorkflowConnection(db, user.id, input);
    revalidate();
  });
}

export async function updateWorkflowConnectionAction(connectionId: string, input: WorkflowConnectionInput) {
  return runAction("workflow:manage", async (user) => {
    await updateWorkflowConnection(db, user.id, parseInput(id, connectionId), input);
    revalidate();
  });
}

export async function setWorkflowConnectionEnabledAction(connectionId: string, enabled: boolean) {
  return runAction("workflow:manage", async (user) => {
    await setWorkflowConnectionEnabled(db, user.id, parseInput(id, connectionId), parseInput(z.boolean(), enabled));
    revalidate();
  });
}

export async function deleteWorkflowConnectionAction(connectionId: string) {
  return runAction("workflow:manage", async (user) => {
    await deleteWorkflowConnection(db, user.id, parseInput(id, connectionId));
    revalidate();
  });
}

export async function createWorkflowMcpServerAction(input: WorkflowMcpServerInput) {
  return runAction("workflow:manage", async (user) => {
    await createWorkflowMcpServer(db, user.id, input);
    revalidate();
  });
}

export async function updateWorkflowMcpServerAction(serverId: string, input: WorkflowMcpServerInput) {
  return runAction("workflow:manage", async (user) => {
    await updateWorkflowMcpServer(db, user.id, parseInput(id, serverId), input);
    revalidate();
  });
}

export async function setWorkflowMcpServerEnabledAction(serverId: string, enabled: boolean) {
  return runAction("workflow:manage", async (user) => {
    await setWorkflowMcpServerEnabled(db, user.id, parseInput(id, serverId), parseInput(z.boolean(), enabled));
    revalidate();
  });
}

export async function deleteWorkflowMcpServerAction(serverId: string) {
  return runAction("workflow:manage", async (user) => {
    await deleteWorkflowMcpServer(db, user.id, parseInput(id, serverId));
    revalidate();
  });
}

/** 连接失败也算执行成功，原因在返回值里 */
export async function testWorkflowMcpServerAction(serverId: string) {
  return runAction("workflow:manage", async (user) => {
    const result = await testWorkflowMcpServer(db, user.id, parseInput(id, serverId));
    revalidate();
    return result;
  });
}

export async function setWorkflowMcpToolAction(toolId: string, input: { enabled: boolean; effect: McpEffect; schemaHash: string }) {
  return runAction("workflow:manage", async (user) => {
    await setWorkflowMcpTool(db, user.id, parseInput(id, toolId), input);
    revalidate();
  });
}
