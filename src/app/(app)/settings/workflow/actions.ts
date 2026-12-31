"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { parseInput } from "@/lib/validate";
import { createWorkflowConnection, deleteWorkflowConnection, setWorkflowConnectionEnabled, updateWorkflowConnection } from "@/lib/workflow/connect/connections";
import type { WorkflowConnectionInput } from "@/lib/workflow/connect/connections-shared";

/** 表单内容由 connections.ts 校验，那里也会按数据库现值再查一次 workflow:manage */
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
