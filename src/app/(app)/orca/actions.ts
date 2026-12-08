"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import {
  deleteBridgeNode,
  issueBridgePairToken,
  revokeBridgeNode,
  rotateBridgeNodeToken,
  setBridgeNodeEnabled,
} from "@/lib/orca/bridge";
import {
  bindRepoToProject,
  exportSessionToDoc,
  setProjectBots,
  setSessionSharedProject,
  syncRepoToNewProject,
  unbindRepoFromProject,
  updateBotRoleTag,
  type SyncRepoToNewProjectInput,
} from "@/lib/orca/service";

async function resolveOriginFromRequest(): Promise<string | null> {
  if (process.env.OA_PUBLIC_BASE_URL?.trim()) return process.env.OA_PUBLIC_BASE_URL.trim().replace(/\/+$/, "");
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (!host) return null;
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("127.") || host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host.split(",")[0].trim()}`;
}

function revalidateOrca(projectId?: string | null) {
  revalidatePath("/orca");
  revalidatePath("/work");
  revalidatePath("/pms");
  if (projectId) revalidatePath(`/pms/projects/${projectId}`);
  else revalidatePath("/pms", "layout");
}

export async function issuePairCodeAction(input: { nodeName?: string | null } = {}) {
  return runAction("orca:admin", async (user) => {
    const baseUrl = await resolveOriginFromRequest();
    const issued = await issueBridgePairToken(db, user, { nodeName: input.nodeName, baseUrl });
    return issued;
  });
}

export async function rotateNodeTokenAction(nodeId: string) {
  return runAction("orca:admin", async (user) => {
    const res = await rotateBridgeNodeToken(db, user, nodeId);
    revalidateOrca();
    return res;
  });
}

export async function toggleNodeEnabledAction(nodeId: string, enabled: boolean) {
  return runAction("orca:admin", async (user) => {
    await setBridgeNodeEnabled(db, user, nodeId, enabled);
    revalidateOrca();
  });
}

export async function revokeNodeAction(nodeId: string) {
  return runAction("orca:admin", async (user) => {
    await revokeBridgeNode(db, user, nodeId);
    revalidateOrca();
  });
}

export async function deleteNodeAction(nodeId: string) {
  return runAction("orca:admin", async (user) => {
    await deleteBridgeNode(db, user, nodeId);
    revalidateOrca();
  });
}

export async function syncRepoToNewProjectAction(input: SyncRepoToNewProjectInput) {
  return runAction("orca:admin", async (user) => {
    const res = await syncRepoToNewProject(db, user, input);
    revalidateOrca(res.project.id);
    return res;
  });
}

export async function bindRepoToProjectAction(input: {
  projectId: string;
  repoId: string;
  isPrimary?: boolean;
  targetBranch?: string | null;
  enableQaReview?: boolean;
}) {
  return runAction("orca:admin", async (user) => {
    await bindRepoToProject(db, user, input);
    revalidateOrca(input.projectId);
  });
}

export async function unbindRepoFromProjectAction(projectId: string, repoId: string) {
  return runAction("orca:admin", async (user) => {
    await unbindRepoFromProject(db, user, projectId, repoId);
    revalidateOrca(projectId);
  });
}

export async function updateBotRoleTagAction(botId: string, roleTag: string) {
  return runAction("orca:admin", async (user) => {
    await updateBotRoleTag(db, user, botId, roleTag);
    revalidateOrca();
  });
}

export async function setProjectBotsAction(input: { projectId: string; botIds: string[]; primaryBotId?: string | null }) {
  return runAction("orca:admin", async (user) => {
    await setProjectBots(db, user, input);
    revalidateOrca(input.projectId);
  });
}

export async function setSessionSharedProjectAction(sessionId: string, projectId: string | null) {
  return runAction("orca:admin", async (user) => {
    const res = await setSessionSharedProject(db, user, sessionId, projectId);
    revalidateOrca(projectId);
    return res;
  });
}

export async function exportSessionToDocAction(input: { sessionId: string; spaceId: string; title?: string | null }) {
  return runAction("orca:view", async (user) => {
    const res = await exportSessionToDoc(db, user, input);
    revalidatePath("/docs");
    return res;
  });
}
