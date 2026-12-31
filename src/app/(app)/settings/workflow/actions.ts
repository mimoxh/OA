"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { parseInput } from "@/lib/validate";
import { createWorkflowConnection, deleteWorkflowConnection, setWorkflowConnectionEnabled, updateWorkflowConnection } from "@/lib/workflow/connect/connections";
import type { WorkflowConnectionInput } from "@/lib/workflow/connect/connections-shared";
import { createWorkflowDatabase, deleteWorkflowDatabase, setWorkflowDatabaseEnabled, testWorkflowDatabase, updateWorkflowDatabase } from "@/lib/workflow/connect/databases";
import type { WorkflowDatabaseInput } from "@/lib/workflow/connect/databases-shared";
import { createWorkflowMcpServer, deleteWorkflowMcpServer, setWorkflowMcpServerEnabled, setWorkflowMcpTool, testWorkflowMcpServer, updateWorkflowMcpServer } from "@/lib/workflow/connect/mcp-servers";
import type { McpEffect, WorkflowMcpServerInput } from "@/lib/workflow/connect/mcp-shared";
import { createWorkflowSkill, deleteWorkflowSkill, getWorkflowSkillHistory, setWorkflowSkillEnabled, updateWorkflowSkill, upgradeSkillInDrafts } from "@/lib/workflow/connect/skills";
import type { WorkflowSkillInput } from "@/lib/workflow/connect/skills-shared";
import { findReferences } from "@/lib/workflow/server/references";

/** 表单内容由 connections.ts、mcp-servers.ts、databases.ts 与 skills.ts 校验，那里也会按数据库现值再查一次 workflow:manage */
const id = z.string().min(1).max(100);
const referenceKind = z.enum(["connection", "mcp_server", "database"]);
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

/** 谁在使用这个连接、MCP Server 或数据库；看不到的流程只给数量 */
export async function getWorkflowReferencesAction(kind: z.infer<typeof referenceKind>, targetId: string) {
  return runAction("workflow:manage", (user) => findReferences(db, user.id, parseInput(referenceKind, kind), parseInput(id, targetId)));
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

export async function createWorkflowDatabaseAction(input: WorkflowDatabaseInput) {
  return runAction("workflow:manage", async (user) => {
    await createWorkflowDatabase(db, user.id, input);
    revalidate();
  });
}

export async function updateWorkflowDatabaseAction(databaseId: string, input: WorkflowDatabaseInput) {
  return runAction("workflow:manage", async (user) => {
    await updateWorkflowDatabase(db, user.id, parseInput(id, databaseId), input);
    revalidate();
  });
}

export async function setWorkflowDatabaseEnabledAction(databaseId: string, enabled: boolean) {
  return runAction("workflow:manage", async (user) => {
    await setWorkflowDatabaseEnabled(db, user.id, parseInput(id, databaseId), parseInput(z.boolean(), enabled));
    revalidate();
  });
}

export async function deleteWorkflowDatabaseAction(databaseId: string) {
  return runAction("workflow:manage", async (user) => {
    await deleteWorkflowDatabase(db, user.id, parseInput(id, databaseId));
    revalidate();
  });
}

/** 连接失败也算执行成功，原因在返回值里 */
export async function testWorkflowDatabaseAction(databaseId: string) {
  return runAction("workflow:manage", async (user) => {
    const result = await testWorkflowDatabase(db, user.id, parseInput(id, databaseId));
    revalidate();
    return result;
  });
}

export async function createWorkflowSkillAction(input: WorkflowSkillInput) {
  return runAction("workflow:manage", async (user) => {
    await createWorkflowSkill(db, user.id, input);
    revalidate();
  });
}

/** 生成新的修订；已发布的流程仍用原修订 */
export async function updateWorkflowSkillAction(skillId: string, input: WorkflowSkillInput, baseRevision: number) {
  return runAction("workflow:manage", async (user) => {
    await updateWorkflowSkill(db, user.id, parseInput(id, skillId), input, parseInput(z.int().min(0), baseRevision));
    revalidate();
  });
}

/** 只改本人能编辑的草稿；另需 workflow:edit，由 upgradeSkillInDrafts 检查 */
export async function upgradeSkillInDraftsAction(skillId: string) {
  return runAction("workflow:manage", async (user) => {
    const result = await upgradeSkillInDrafts(db, user.id, parseInput(id, skillId));
    revalidate();
    return result;
  });
}

export async function setWorkflowSkillEnabledAction(skillId: string, enabled: boolean) {
  return runAction("workflow:manage", async (user) => {
    await setWorkflowSkillEnabled(db, user.id, parseInput(id, skillId), parseInput(z.boolean(), enabled));
    revalidate();
  });
}

export async function deleteWorkflowSkillAction(skillId: string) {
  return runAction("workflow:manage", async (user) => {
    await deleteWorkflowSkill(db, user.id, parseInput(id, skillId));
    revalidate();
  });
}

export async function getWorkflowSkillHistoryAction(skillId: string) {
  return runAction("workflow:manage", (user) => getWorkflowSkillHistory(db, user.id, parseInput(id, skillId)));
}
