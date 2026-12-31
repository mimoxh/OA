/**
 * 「运行已更新」实时事件：只带运行编号与状态，提示打开着的页面重新读取。
 *
 * 试运行只通知能试运行（能编辑）的人，正式运行通知能查看流程的成员；权限按数据库现值，每次发送前重新计算。
 */
import "server-only";
import type { DbClient } from "@/lib/db";
import { queueEvent, withRealtimeBuffer } from "@/lib/realtime/buffer";
import { WORKFLOW_RUN_EVENT, type WorkflowRunEvent } from "@/lib/realtime/events";
import { workflowAudience } from "./access";
import type { RootClient } from "./engine";

/** 放进当前的实时事件缓冲区，提交后下发 */
export async function queueRunUpdated(client: DbClient, runId: string): Promise<void> {
  const run = await client.workflowRun.findUnique({ where: { id: runId }, select: { workflowId: true, status: true, mode: true } });
  if (!run) return;
  const event: WorkflowRunEvent = { type: WORKFLOW_RUN_EVENT, runId, workflowId: run.workflowId, status: run.status };
  queueEvent(await workflowAudience(client, run.workflowId, run.mode === "TRIAL" ? "trial" : "view"), { ...event });
}

/** 同一个运行两次事件的最小间隔 */
const MIN_GAP_MS = 300;

/** 给执行器用：不阻塞执行，同一运行密集的变化合并发送，最后一次变化一定会发出 */
export function runUpdatePublisher(client: RootClient): (runId: string) => void {
  /** 正在发送的运行；值表示期间又有变化 */
  const busy = new Map<string, boolean>();
  const drain = async (runId: string) => {
    try {
      do {
        busy.set(runId, false);
        await (await withRealtimeBuffer(() => queueRunUpdated(client, runId))).flush();
        await new Promise((r) => setTimeout(r, MIN_GAP_MS));
      } while (busy.get(runId));
    } catch (e) {
      console.error("[workflow] 运行更新事件发送失败", runId, e instanceof Error ? e.message : e);
    } finally {
      busy.delete(runId);
    }
  };
  return (runId) => {
    if (busy.has(runId)) busy.set(runId, true);
    else {
      busy.set(runId, false);
      void drain(runId);
    }
  };
}
