"use client";

/**
 * IM 对话直接建任务（无需 AI）：消息菜单「转为任务」与输入框工具栏「新建任务」唤起同一个轻量对话框。
 * 预填标题（消息首行净化文本）/ 描述（消息全文）/ 负责人（默认自己，单聊一键切对方，群聊可选成员）/ 协作人 / 优先级 / 截止日期，
 * 「所属项目」默认不关联（独立任务 TSK-*）；「来源会话成员可见」「同时在本会话发送任务卡片」默认开启。
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/input";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { blankTaskQuickValue, TaskQuickFields, type TaskQuickValue } from "@/components/pms/task-quick-form";
import type { ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import type { MemberOption } from "@/lib/oa/types";
import { createTaskFromMessage } from "@/app/(app)/messages/task-actions";
import { canCreateTaskIn, taskDraftFromMessage } from "./quick-task-model";
import { useGroupMembers } from "./store";

type OpenArgs = { message?: MessageDTO | null; threadRootId?: string | null };
type QuickTaskApi = { open: (args?: OpenArgs) => void };

const QuickTaskContext = createContext<QuickTaskApi | null>(null);

/** 当前会话能转任务时返回打开对话框的入口；会话不支持（系统通知 / AI Studio）或不在聊天页时为 null */
export function useQuickTask(): QuickTaskApi | null {
  return useContext(QuickTaskContext);
}

export function QuickTaskProvider({
  conv,
  me,
  memberOptions,
  children,
}: {
  conv: ConversationDTO;
  me: UserLite;
  memberOptions: MemberOption[];
  children: ReactNode;
}) {
  const [state, setState] = useState<(OpenArgs & { key: number }) | null>(null);
  const enabled = canCreateTaskIn(conv);
  const api = useMemo<QuickTaskApi | null>(() => (enabled ? { open: (args = {}) => setState({ ...args, key: Date.now() }) } : null), [enabled]);
  return (
    <QuickTaskContext.Provider value={api}>
      {children}
      {state && (
        <QuickTaskDialog
          key={state.key}
          conv={conv}
          me={me}
          memberOptions={memberOptions}
          message={state.message ?? null}
          threadRootId={state.threadRootId ?? null}
          onClose={() => setState(null)}
        />
      )}
    </QuickTaskContext.Provider>
  );
}

function QuickTaskDialog({
  conv,
  me,
  memberOptions,
  message,
  threadRootId,
  onClose,
}: {
  conv: ConversationDTO;
  me: UserLite;
  memberOptions: MemberOption[];
  message: MessageDTO | null;
  threadRootId: string | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const groupMembers = useGroupMembers(conv.id);
  const [form, setForm] = useState<TaskQuickValue>(() => blankTaskQuickValue(me.id, message ? taskDraftFromMessage(message) : {}));
  const [sourceVisible, setSourceVisible] = useState(true);
  const [sendCard, setSendCard] = useState(true);
  const [clientMsgId] = useState(() => `task-card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);

  const people = useMemo(() => memberOptions.filter((m) => !m.isBot), [memberOptions]);
  const byId = useMemo(() => new Map(people.map((m) => [m.id, m])), [people]);
  const asOption = (u: UserLite): MemberOption => byId.get(u.id) ?? { ...u, title: null, department: null };
  const peerHuman = conv.type === "DIRECT" && conv.peerId && !conv.peerIsBot;

  // 负责人候选：单聊为自己与对方，群聊为群成员（机器人除外），不在列表里的再从全体成员补齐
  const assignees = useMemo(() => {
    const list: MemberOption[] = [asOption(me)];
    if (conv.type === "DIRECT" && peerHuman) list.push(asOption({ id: conv.peerId!, name: conv.name, avatarColor: conv.avatarColor }));
    if (conv.type === "GROUP") for (const m of groupMembers ?? []) if (m.id !== me.id && byId.has(m.id)) list.push(byId.get(m.id)!);
    const seen = new Set(list.map((m) => m.id));
    return [...list, ...people.filter((m) => !seen.has(m.id))];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.type, conv.peerId, conv.name, conv.avatarColor, peerHuman, groupMembers, people, byId, me]);

  const quickAssignees = [{ id: me.id, label: "我" }, ...(peerHuman ? [{ id: conv.peerId!, label: conv.peerRemark || conv.name }] : [])];

  const submit = () => {
    const title = form.title.trim();
    if (!title) return;
    run(
      () =>
        createTaskFromMessage({
          conversationId: conv.id,
          messageId: message?.id ?? null,
          threadRootId: message ? null : threadRootId,
          title,
          description: form.description.trim() || null,
          assigneeId: form.assigneeId,
          collaboratorIds: form.collaboratorIds,
          priority: form.priority,
          dueDate: form.dueDate || null,
          projectId: form.projectId,
          sourceVisible,
          sendCard,
          clientMsgId,
        }),
      {
        refresh: false,
        onSuccess: (d) => {
          onClose();
          toast.success(`已创建任务 ${d.code}`, { action: { label: "查看任务", onClick: () => router.push(d.href) } });
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent
        size="lg"
        title={message ? "转为任务" : "新建任务"}
        description={message ? "把这条消息直接转成任务，来源会话与原消息会记录在任务上" : "在当前会话里新建任务，并记录来源会话"}
        footer={
          <>
            <Button onClick={onClose}>取消</Button>
            <Button variant="primary" loading={pending} disabled={!form.title.trim()} onClick={submit}>
              创建任务
            </Button>
          </>
        }
      >
        <form
          data-quick-task-dialog={message?.id ?? "composer"}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <TaskQuickFields value={form} onChange={setForm} assignees={assignees} people={people} quickAssignees={quickAssignees} disabled={pending} />
          <div className="mt-3 flex flex-col gap-2 rounded-md bg-sidebar px-3 py-2.5">
            <Checkbox
              label={
                <span>
                  来源会话成员可见
                  <span className="ml-1 text-xs text-ink-3">{form.projectId ? "（项目任务按项目成员权限可见）" : "（关闭后仅参与人可见）"}</span>
                </span>
              }
              checked={sourceVisible}
              disabled={pending || !!form.projectId}
              onChange={(e) => setSourceVisible(e.target.checked)}
            />
            <Checkbox label="同时在本会话发送任务卡片" checked={sendCard} disabled={pending} onChange={(e) => setSendCard(e.target.checked)} />
          </div>
          <button type="submit" className="hidden" />
        </form>
      </DialogContent>
    </Dialog>
  );
}
