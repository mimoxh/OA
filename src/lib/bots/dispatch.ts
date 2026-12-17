/**
 * 用户消息 → 机器人的唯一投递入口：消息落库（事务已提交）后调用，加载一次消息、做一次公共守卫，再交给三类机器人的适配器。
 *
 * 只有 messages/actions.ts 的四个发送动作会调用它。代用户写消息的其他路径（AI 动作网关、任务分享）不触发机器人。
 * 哪个发送入口触发哪类机器人由各适配器的 origins 声明，入口之间的差异是有意保留的（规格 D6）。
 */
import "server-only";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { db, type DbClient } from "@/lib/db";
import { dispatchMessageWebhooks } from "@/lib/im/webhook-outbound";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import type { BotKind } from "./bots-shared";
import { loadBotTriggerMessage, type BotTriggerMessage } from "./trigger-message";

/** 消息来自哪个发送入口：文本、文件、分享业务对象、分享网页链接 */
export type BotMessageOrigin = "text" | "file" | "share_ref" | "share_link";

type BotDispatchAdapter = {
  kind: BotKind;
  origins: readonly BotMessageOrigin[];
  handle: (client: DbClient, message: BotTriggerMessage) => Promise<unknown>;
};

const ADAPTERS: readonly BotDispatchAdapter[] = [
  {
    kind: "webhook",
    origins: ["text", "file", "share_ref", "share_link"],
    handle: (client, message) => dispatchMessageWebhooks(message.id, client, message),
  },
  {
    kind: "ai",
    origins: ["text", "share_link"],
    handle: (client, message) => dispatchAiReplies(message.id, client, message),
  },
  { kind: "orca", origins: ["text"], handle: dispatchToOrca },
];

/** 项目群话题、原生群组、普通群私密支线各管一种会话，同一条消息最多命中一个。插件关闭时不加载这些模块，也不读 Orca 表 */
async function dispatchToOrca(client: DbClient, message: BotTriggerMessage): Promise<void> {
  if (!(await isOrcaPluginEnabled(client))) return;
  const [{ dispatchProjectGroupOrcaMentions }, { dispatchNativeGroupMessage }, { dispatchGroupBranchMessage }] = await Promise.all([
    import("@/lib/orca/session-chat"),
    import("@/lib/orca/native-group-messaging"),
    import("@/lib/orca/group-branch-dispatch"),
  ]);
  for (const dispatch of [dispatchProjectGroupOrcaMentions, dispatchNativeGroupMessage, dispatchGroupBranchMessage]) {
    await isolated("orca", message.id, () => dispatch(client, message.id, { message }));
  }
}

/** 把一条新消息投递给会话里该触发的机器人。永不抛出；三类并行，互不等待，一类失败不影响其他 */
export async function dispatchBotMessage(messageId: string, origin: BotMessageOrigin, client: DbClient = db): Promise<void> {
  await isolated("all", messageId, async () => {
    const message = await loadBotTriggerMessage(client, messageId);
    if (!message) return;
    await Promise.all(ADAPTERS.filter((a) => a.origins.includes(origin)).map((a) => isolated(a.kind, messageId, () => a.handle(client, message))));
  });
}

async function isolated(kind: BotKind | "all", messageId: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (e) {
    console.error(`[bots] dispatch failed kind=${kind} messageId=${messageId}`, describeError(e));
  }
}

/** Prisma 的报错会附上整段查询参数（可能含消息正文），原因在最后一行：日志只留这一行和调用栈 */
function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const reason = e.message.trim().split("\n").at(-1);
  const frames = (e.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line));
  return [`${e.name}: ${reason}`, ...frames].join("\n");
}
