/**
 * 人工审批节点：以运行身份为申请人发起审批，等结果后继续。
 *
 * - 审批单的 bizType 是 workflow_node：结束时只执行唤醒节点的回调（approval-hooks.ts），不触发流程原本的业务记账。
 * - 回调只唤醒，结果在恢复时按审批单现值读取；漏掉唤醒也会在下一次轮询时发现。
 * - 设了超时的，到期后撤回审批单，再按 onTimeout 处理。到期与审批同时发生时，先提交的生效。
 * - 与「发起审批」用同样的规则：业务专用流程不能用，表单按流程当前的定义检查。
 */
import type { ApprovalInstance } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { validateFormData } from "@/lib/oa/form";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { parseFormSchema, startApproval, withdrawApproval, type FormField } from "@/lib/services/approval";
import { renderTemplate, parseTemplate } from "../../core/expression";
import { TIMEOUT_STATUS } from "../../core/exits";
import type { WorkflowNode } from "../../core/types";
import type { NodeAdapters, NodeResult, RootClient } from "../engine";
import { APPROVAL_BIZ_TYPE, APPROVAL_TIMEOUT_WAIT, APPROVAL_WAIT } from "../wait";
import { NodeError, done, evaluateArgs, rejected } from "./value";

type Config = Extract<WorkflowNode, { type: "approval" }>["config"];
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
  async execute({ client, node, identity, input, nodeRunId, now }) {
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
    return outcome(client, node.config, result, now(), FIRST_POLL_MS);
  },
  /** 按 trialResult 模拟结果，不建审批单，也不通知任何人 */
  async dryRun({ client, node: { config }, input }) {
    const { flow, title, data } = await prepare(client, input as Input);
    const simulated = { simulated: true, approvalId: "", no: "", comment: null, flow: flow.name, title, formData: data };
    if (config.trialResult === "rejected") return rejected({ ...simulated, status: "rejected" });
    if (config.trialResult !== "timeout") return done({ ...simulated, status: "approved" });
    if (!config.timeoutHours) throw new NodeError("node_failed", "审批没有设置超时，不能模拟超时");
    return timedOut(config, simulated);
  },
  async resume({ client, node: { config }, nodeRunId, wait, now }) {
    const { refId } = wait;
    const load = () => (refId ? client.approvalInstance.findUnique({ where: { id: refId } }) : null);
    const inst = await load();
    if (!inst) throw new NodeError("node_failed", "审批单已不存在");
    const deadline = deadlineOf(config, inst);
    const due = inst.status === "PENDING" && deadline !== null && now() >= deadline;
    if (wait.kind === APPROVAL_TIMEOUT_WAIT || (due && (await withdrawExpired(client, inst, nodeRunId, overdue(config))))) return timedOut(config, { approvalId: inst.id, no: inst.no });
    // 没撤回成：审批人刚好在这时处理了
    return outcome(client, config, due ? ((await load()) ?? inst) : inst, now(), POLL_MS);
  },
};

const deadlineOf = ({ timeoutHours }: Config, { createdAt }: ApprovalInstance): Date | null => (timeoutHours ? new Date(createdAt.getTime() + timeoutHours * 3_600_000) : null);
const overdue = ({ timeoutHours }: Config) => `超过 ${timeoutHours} 小时没有处理`;

/** 撤回到期的审批单并在节点上记下是因为到期。审批单已有结果，或节点已不在等待（运行被取消）时什么也不做，返回 false */
async function withdrawExpired(client: RootClient, { id, applicantId, bizId }: ApprovalInstance, nodeRunId: string, reason: string): Promise<boolean> {
  const { result, flush } = await withRealtimeBuffer(() =>
    client.$transaction(async (tx) => {
      // 先写再读：拿到写锁后看到的才是最新状态。写入的是原值
      const pending = await tx.approvalInstance.updateMany({ where: { id, status: "PENDING" }, data: { bizId } });
      if (!pending.count) return false;
      const waiting = await tx.workflowNodeRun.updateMany({ where: { id: nodeRunId, status: "WAITING" }, data: { waitKind: APPROVAL_TIMEOUT_WAIT } });
      if (!waiting.count) return false;
      await withdrawApproval(tx, { instanceId: id, userId: applicantId, reason: `${reason}，工作流自动撤回` });
      return true;
    }),
  );
  await flush().catch((e) => console.error("[workflow] 通知下发失败", e));
  return result;
}

function timedOut(config: Config, output: Record<string, unknown>): NodeResult {
  const reason = overdue(config);
  if (config.onTimeout === "fail") throw new NodeError("node_failed", `审批${reason}，已撤回`);
  return config.onTimeout === "timeout" ? rejected({ ...output, status: TIMEOUT_STATUS, comment: reason }) : rejected({ ...output, status: "rejected", comment: `${reason}，按驳回处理` });
}

async function outcome(client: DbClient, config: Config, inst: ApprovalInstance, now: Date, pollMs: number): Promise<NodeResult> {
  const { id, no, status } = inst;
  if (status === "PENDING") {
    const next = now.getTime() + pollMs;
    return { status: "waiting", kind: APPROVAL_WAIT, refId: id, resumeAt: new Date(Math.min(next, deadlineOf(config, inst)?.getTime() ?? next)) };
  }
  const last = await client.approvalTask.findFirst({ where: { instanceId: id, status: { in: ["APPROVED", "REJECTED"] } }, orderBy: { actedAt: "desc" }, select: { comment: true } });
  const output = { status: status.toLowerCase(), approvalId: id, no, comment: last?.comment ?? null };
  return status === "APPROVED" ? done(output) : rejected(output);
}
