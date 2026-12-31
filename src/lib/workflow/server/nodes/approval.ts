/**
 * 人工审批节点：以运行身份为申请人发起审批，等结果后继续。
 *
 * - 审批单的 bizType 是 workflow_node：结束时只执行唤醒节点的回调（approval-hooks.ts），不触发流程原本的业务记账。
 * - 回调只唤醒，结果在恢复时按审批单现值读取；漏掉唤醒也会在下一次轮询时发现。
 * - 与「发起审批」用同样的规则：业务专用流程不能用，表单按流程当前的定义检查。
 */
import type { ApprovalInstance } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { validateFormData } from "@/lib/oa/form";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { parseFormSchema, startApproval, type FormField } from "@/lib/services/approval";
import { renderTemplate, parseTemplate } from "../../core/expression";
import type { NodeAdapters, NodeResult } from "../engine";
import { APPROVAL_BIZ_TYPE, APPROVAL_WAIT } from "../wait";
import { NodeError, done, evaluateArgs, rejected } from "./value";

type Input = { flowKey: string; title: string; formData: Record<string, unknown> };

const TITLE_MAX = 100;
/** 审批结束会立即唤醒，这里只是兜底 */
const POLL_MS = 5 * 60_000;
/** 发起后、等待状态落库前就审完的唤醒不到，第一次早点查 */
const FIRST_POLL_MS = 15_000;

/** 可以由成员发起的审批流程；没有则为 null */
export async function findApprovalFlow(client: DbClient, key: string): Promise<{ key: string; name: string; fields: FormField[] } | null> {
  const flow = await client.approvalFlow.findFirst({ where: { key, enabled: true, system: false }, select: { key: true, name: true, formSchema: true } });
  return flow && { key: flow.key, name: flow.name, fields: parseFormSchema(flow.formSchema) };
}

async function prepare(client: DbClient, { flowKey, title, formData }: Input) {
  const flow = await findApprovalFlow(client, flowKey);
  if (!flow) throw new NodeError("node_failed", `审批流程「${flowKey}」不存在、已停用，或由业务单据专用`);
  if (!title) throw new NodeError("node_failed", "审批标题为空");
  const { data, errors } = validateFormData(flow.fields, formData);
  const problem = Object.values(errors)[0];
  if (problem) throw new NodeError("node_failed", `审批表单不正确：${problem}`);
  const people = new Set(flow.fields.flatMap((f) => (f.type === "user" && data[f.name] ? [String(data[f.name])] : [])));
  if (people.size && (await client.user.count({ where: { id: { in: [...people] }, active: true } })) !== people.size) throw new NodeError("node_failed", "审批表单里的成员不存在或已停用");
  return { flow, title: title.slice(0, TITLE_MAX), data };
}

export const approvalNode: NodeAdapters["approval"] = {
  effect: () => "write",
  requires: () => ["oa:view"],
  validate: () => null,
  resolveInput: ({ config }, scope): Input => ({ flowKey: config.flowKey, title: renderTemplate(parseTemplate(config.title), scope).trim(), formData: evaluateArgs(config.args, scope) }),
  async execute({ client, identity, input, nodeRunId, now }) {
    const { result, flush } = await withRealtimeBuffer(() =>
      client.$transaction(async (tx) => {
        const link = { bizType: APPROVAL_BIZ_TYPE, bizId: nodeRunId };
        const prior = await tx.approvalInstance.findFirst({ where: link });
        if (prior) return prior;
        const { flow, title, data } = await prepare(tx, input as Input);
        return startApproval(tx, { flowKey: flow.key, title, applicantId: identity.userId, formData: data, ...link });
      }),
    );
    await flush().catch((e) => console.error("[workflow] 通知下发失败", e));
    return outcome(client, result, now(), FIRST_POLL_MS);
  },
  async dryRun({ client, input }) {
    const { flow, title, data } = await prepare(client, input as Input);
    return done({ status: "approved", simulated: true, approvalId: "", no: "", comment: null, flow: flow.name, title, formData: data });
  },
  async resume({ client, wait, now }) {
    const inst = wait.kind === APPROVAL_WAIT && wait.refId ? await client.approvalInstance.findUnique({ where: { id: wait.refId } }) : null;
    if (!inst) throw new NodeError("node_failed", "审批单已不存在");
    return outcome(client, inst, now(), POLL_MS);
  },
};

async function outcome(client: DbClient, { id, no, status }: ApprovalInstance, now: Date, pollMs: number): Promise<NodeResult> {
  if (status === "PENDING") return { status: "waiting", kind: APPROVAL_WAIT, refId: id, resumeAt: new Date(now.getTime() + pollMs) };
  const last = await client.approvalTask.findFirst({ where: { instanceId: id, status: { in: ["APPROVED", "REJECTED"] } }, orderBy: { actedAt: "desc" }, select: { comment: true } });
  const output = { status: status.toLowerCase(), approvalId: id, no, comment: last?.comment ?? null };
  return status === "APPROVED" ? done(output) : rejected(output);
}
