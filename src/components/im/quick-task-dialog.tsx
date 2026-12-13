"use client";

/**
 * IM 对话直接建任务（无需 AI）：消息菜单「转为任务」与输入框工具栏「新建任务」唤起同一个轻量对话框。
 * 预填标题（消息首行净化文本）/ 描述（消息全文）/ 负责人（默认自己，单聊一键切对方，群聊可选成员）/ 协作人 / 优先级 / 截止日期，
 * 「所属项目」默认不关联（独立任务 TSK-*）；「来源会话成员可见」「同时在本会话发送任务卡片」默认开启。
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/input";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { blankTaskQuickValue, TaskQuickFields, type TaskQuickValue } from "@/components/pms/task-quick-form";
import { useTaskProjectCanManage } from "@/components/pms/task-project-picker";
import { commitTaskDraftMedia, type PendingInlineImage } from "@/components/pms/task-draft-attachments";
import type { ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import type { MemberOption } from "@/lib/oa/types";
import { createTaskFromMessage } from "@/app/(app)/messages/task-actions";
import {
  defaultOrcaDraftConfig,
  findOrcaBotByVirtualUserId,
  TaskOrcaConfigBar,
  TaskOrcaQuickBotPicker,
  useProjectOrcaDispatchOptions,
  type OrcaDraftDispatchConfig,
} from "@/components/orca/task-orca-assign-bar";
import { orcaDraftPushRemoteOverride } from "@/lib/orca/dispatch-draft";
import {
  canCreateTaskIn,
  extractDocIdsFromMessage,
  isGenericDocShareLine,
  plainTitleLine,
  prefillAttachmentsFromMessage,
  taskDraftFromMessage,
} from "./quick-task-model";
import { useGroupMembers } from "./store";
import { resolveDispatchWorkMode } from "@/lib/orca/dispatch-options-live";
import { describeTakeoverOutcome, type OrcaCreateDispatchConfig } from "@/lib/orca/task-takeover-shared";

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
  orcaEnabled = false,
  children,
}: {
  conv: ConversationDTO;
  me: UserLite;
  memberOptions: MemberOption[];
  orcaEnabled?: boolean;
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
          orcaEnabled={orcaEnabled}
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
  orcaEnabled = false,
  message,
  threadRootId,
  onClose,
}: {
  conv: ConversationDTO;
  me: UserLite;
  memberOptions: MemberOption[];
  orcaEnabled?: boolean;
  message: MessageDTO | null;
  threadRootId: string | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const groupMembers = useGroupMembers(conv.id);
  const defaultProjectId = conv.bizType === "project" && conv.bizId ? conv.bizId : null;
  const defaultProject = defaultProjectId ? { id: defaultProjectId, code: "", name: conv.name.replace(/^项目 · /, ""), icon: "💻" } : null;
  const [committing, setCommitting] = useState(false);
  const [form, setForm] = useState<TaskQuickValue>(() =>
    blankTaskQuickValue(
      me.id,
      {
        ...(defaultProjectId ? { projectId: defaultProjectId, project: defaultProject } : {}),
        ...(message ? { ...taskDraftFromMessage(message), attachments: prefillAttachmentsFromMessage(message) } : {}),
      },
    ),
  );
  const orcaOptions = useProjectOrcaDispatchOptions(form.projectId, null, orcaEnabled);
  const [orcaConfigOverride, setOrcaConfigOverride] = useState<{ projectId: string | null; config: OrcaDraftDispatchConfig } | null>(null);
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const projectCanManage = useTaskProjectCanManage(form.projectId, form.project?.canManage);
  // 项目任务且非项目管理者：负责人 / 协作人控件锁定；未手动改过的默认负责人（自己 / 来源 Bot）在提交时丢弃
  const assignLocked = Boolean(form.projectId) && projectCanManage === false;
  const orcaConfig =
    orcaConfigOverride && orcaConfigOverride.projectId === form.projectId
      ? orcaConfigOverride.config
      : defaultOrcaDraftConfig(orcaOptions);
  const setOrcaConfig = (config: OrcaDraftDispatchConfig) => setOrcaConfigOverride({ projectId: form.projectId, config });

  // 若来源消息来自项目群内的某 Orca 专职 Bot 且用户尚未手动改负责人，自动派生该 Bot 为默认负责人
  const senderOrcaBot =
    !assigneeTouched && orcaOptions?.bound && orcaOptions.canDispatch && message?.sender?.id
      ? orcaOptions.bots.find((b) => b.virtualUserId === message.sender?.id) ?? null
      : null;
  const effectiveAssigneeId = senderOrcaBot ? senderOrcaBot.virtualUserId : form.assigneeId;
  const titleTouchedRef = useRef(false);
  const inlineImagesRef = useRef<PendingInlineImage[]>([]);
  const [sourceVisible, setSourceVisible] = useState(true);
  const [sendCard, setSendCard] = useState(true);
  const [clientMsgId] = useState(() => `task-card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);

  // 分享的云文档消息：异步水合首篇云文档标题，自动优化默认标题「处理文档：<标题>」（若用户已手改标题则不覆盖）
  useEffect(() => {
    if (!message || message.type !== "TEXT") return;
    const docIds = extractDocIdsFromMessage(message);
    if (!docIds.length) return;
    const firstLine = (message.text ?? "").split("\n").map(plainTitleLine).find((l) => l.length > 0) ?? "";
    const needsTitleUpgrade = isGenericDocShareLine(firstLine);
    const ctrl = new AbortController();
    fetch(`/api/docs/${encodeURIComponent(docIds[0])}/peek?summary=1`, { signal: ctrl.signal, cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { status?: string; title?: string } | null) => {
        if (!d || d.status !== "ok" || !d.title) return;
        setForm((prev) => {
          const nextDocs = prev.attachments.docs.map((doc) => (doc.docId === docIds[0] ? { ...doc, title: d.title } : doc));
          if (!needsTitleUpgrade || titleTouchedRef.current) {
            return { ...prev, attachments: { ...prev.attachments, docs: nextDocs } };
          }
          const refined = taskDraftFromMessage(message, { docTitle: d.title });
          return {
            ...prev,
            title: refined.title,
            description: prev.description === taskDraftFromMessage(message).description ? refined.description : prev.description,
            attachments: { ...prev.attachments, docs: nextDocs },
          };
        });
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [message]);

  useEffect(() => {
    return () => {
      for (const it of inlineImagesRef.current) {
        try {
          URL.revokeObjectURL(it.blobUrl);
        } catch {}
      }
      inlineImagesRef.current = [];
    };
  }, []);

  const stageInlineImage = (file: File) => {
    const blobUrl = URL.createObjectURL(file);
    inlineImagesRef.current.push({ blobUrl, file });
    return blobUrl;
  };

  const busy = pending || committing;

  const people = useMemo(() => memberOptions.filter((m) => !m.isBot), [memberOptions]);
  const byId = useMemo(() => new Map(people.map((m) => [m.id, m])), [people]);
  const asOption = (u: UserLite): MemberOption => byId.get(u.id) ?? { ...u, title: null, department: null };
  const peerHuman = conv.type === "DIRECT" && conv.peerId && !conv.peerIsBot;

  // 负责人候选：单聊为自己与对方，群聊为群成员（普通机器人除外），若当前项目已绑定 Orca 且有派单权则并入项目 Orca 专职 Bot
  const assignees = useMemo(() => {
    const orcaMembers: MemberOption[] =
      orcaOptions?.enabled && orcaOptions.bound && orcaOptions.canDispatch
        ? orcaOptions.bots.map((b) => ({
            id: b.virtualUserId,
            name: `Orca · ${b.name}`,
            avatarColor: b.avatarColor,
            title: b.isPrimary ? "Orca 主责编排" : "Orca 专职协办",
            department: "Orca 研发团队",
            isBot: true,
          }))
        : [];
    const list: MemberOption[] = [...orcaMembers, asOption(me)];
    if (conv.type === "DIRECT" && peerHuman) list.push(asOption({ id: conv.peerId!, name: conv.name, avatarColor: conv.avatarColor }));
    if (conv.type === "GROUP") for (const m of groupMembers ?? []) if (m.id !== me.id && byId.has(m.id)) list.push(byId.get(m.id)!);
    const seen = new Set(list.map((m) => m.id));
    return [...list, ...people.filter((m) => !seen.has(m.id))];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.type, conv.peerId, conv.name, conv.avatarColor, peerHuman, groupMembers, people, byId, me, orcaOptions]);

  // 协作人候选：项目可派单时并入 Orca 专职 Bot（与负责人候选同一批，id 去重）
  const collabPeopleWithOrca = useMemo(() => {
    if (!orcaOptions?.enabled || !orcaOptions.bound || !orcaOptions.canDispatch) return people;
    const seen = new Set(people.map((m) => m.id));
    const extras: MemberOption[] = orcaOptions.bots
      .filter((b) => !seen.has(b.virtualUserId))
      .map((b) => ({
        id: b.virtualUserId,
        name: `Orca · ${b.name}`,
        avatarColor: b.avatarColor,
        title: b.isPrimary ? "Orca 主责编排" : "Orca 专职协办",
        department: "Orca 研发团队",
        isBot: true,
      }));
    return [...people, ...extras];
  }, [people, orcaOptions]);

  const quickAssignees = [{ id: me.id, label: "我" }, ...(peerHuman ? [{ id: conv.peerId!, label: conv.peerRemark || conv.name }] : [])];

  const submit = () => {
    const title = form.title.trim();
    if (!title || busy) return;
    const snapDesc = form.description;
    const snapDraft = form.attachments;
    const snapInline = [...inlineImagesRef.current];
    const submitAssigneeId = assignLocked && !assigneeTouched ? null : effectiveAssigneeId;
    const snapOrcaBot = findOrcaBotByVirtualUserId(orcaOptions, submitAssigneeId);
    const snapOrcaConfig = { ...orcaConfig, workMode: resolveDispatchWorkMode(orcaOptions, orcaConfig.workMode) };
    run(
      () =>
        createTaskFromMessage({
          conversationId: conv.id,
          messageId: message?.id ?? null,
          threadRootId: message ? null : threadRootId,
          title,
          description: snapDesc.trim() || null,
          assigneeId: submitAssigneeId,
          collaboratorIds: form.collaboratorIds,
          priority: form.priority,
          dueDate: form.dueDate || null,
          projectId: form.projectId,
          sourceVisible,
          sendCard,
          clientMsgId,
          docIds: snapDraft.docs.map((d) => d.docId),
          imItems: snapDraft.imFiles.map((f) => ({
            attachmentId: f.attachmentId,
            conversationId: f.conversationId,
            messageId: f.messageId ?? null,
          })),
        }, snapOrcaBot
          ? {
              orcaDispatch: {
                targetRepoId: snapOrcaConfig.targetRepoId || undefined,
                baseBranch: snapOrcaConfig.baseBranch.trim() || undefined,
                executionMode: snapOrcaConfig.executionMode,
                acceptanceNotes: snapOrcaConfig.acceptanceNotes.trim() || null,
                hostSetupId: snapOrcaConfig.hostSetupId !== "auto" ? snapOrcaConfig.hostSetupId : undefined,
                workMode: snapOrcaConfig.workMode,
                pushRemoteName: orcaDraftPushRemoteOverride(snapOrcaConfig),
              } satisfies OrcaCreateDispatchConfig,
            }
          : undefined),
      {
        refresh: false,
        onSuccess: (d) => {
          inlineImagesRef.current = [];
          void (async () => {
            let mediaFailed = false;
            if (snapDraft.files.length > 0 || snapInline.length > 0) {
              setCommitting(true);
              try {
                await commitTaskDraftMedia({
                  taskId: d.taskId,
                  description: snapDesc,
                  draft: snapDraft,
                  inlineImages: snapInline,
                  skipDocAndIm: true,
                });
              } catch {
                mediaFailed = true;
              } finally {
                setCommitting(false);
              }
            }
            onClose();
            const action = { label: "查看任务", onClick: () => router.push(d.href) };
            if (mediaFailed) toast.error("任务已创建，但附件上传失败，请在任务详情重新上传", { action });
            else {
              const outcome = describeTakeoverOutcome(d.takeover ?? [], snapOrcaBot?.name);
              const message = d.takeover?.length ? outcome.message : `已创建任务 ${d.code}`;
              toast[outcome.tone](message, { action });
            }
          })();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(v) => !v && !busy && onClose()}>
      <DialogContent
        size="lg"
        title={message ? "转为任务" : "新建任务"}
        description={message ? "把这条消息直接转成任务，来源会话与原消息会记录在任务上" : "在当前会话里新建任务，并记录来源会话"}
        footer={
          <>
            <Button onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button variant="primary" loading={busy} disabled={!form.title.trim()} onClick={submit}>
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
          <TaskQuickFields
            value={{ ...form, assigneeId: effectiveAssigneeId }}
            onChange={(next) => {
              if (next.title !== form.title) titleTouchedRef.current = true;
              if (next.assigneeId !== effectiveAssigneeId) setAssigneeTouched(true);
              if (next.projectId !== form.projectId && findOrcaBotByVirtualUserId(orcaOptions, next.assigneeId)) {
                setForm({ ...next, assigneeId: me.id });
              } else if (next.projectId !== form.projectId && next.projectId && next.project?.canManage === false && !assigneeTouched) {
                setForm({ ...next, assigneeId: null });
              } else {
                setForm(next);
              }
            }}
            assignees={assignees}
            people={collabPeopleWithOrca}
            quickAssignees={quickAssignees}
            onStageInlineImage={stageInlineImage}
            disabled={busy}
            canAssign={!assignLocked}
            canManageCollaborators={!assignLocked}
          />
          <div className="mt-2.5 space-y-2.5">
            <TaskOrcaQuickBotPicker
              orcaEnabled={Boolean(orcaOptions?.enabled)}
              projectId={form.projectId}
              options={orcaOptions}
              assigneeId={effectiveAssigneeId}
              onSelectBotUser={(virtualUserId) => {
                setAssigneeTouched(true);
                setForm((f) => ({ ...f, assigneeId: virtualUserId }));
              }}
              disabled={busy || assignLocked}
            />
            <TaskOrcaConfigBar
              options={orcaOptions}
              assigneeId={effectiveAssigneeId}
              value={orcaConfig}
              onChange={setOrcaConfig}
              disabled={busy}
            />
          </div>
          <div className="mt-3 flex flex-col gap-2 rounded-md bg-sidebar px-3 py-2.5">
            <Checkbox
              label={
                <span>
                  来源会话成员可见
                  <span className="ml-1 text-xs text-ink-3">{form.projectId ? "（项目任务按项目成员权限可见）" : "（关闭后仅参与人可见）"}</span>
                </span>
              }
              checked={sourceVisible}
              disabled={busy || !!form.projectId}
              onChange={(e) => setSourceVisible(e.target.checked)}
            />
            <Checkbox label="同时在本会话发送任务卡片" checked={sendCard} disabled={busy} onChange={(e) => setSendCard(e.target.checked)} />
          </div>
          <button type="submit" className="hidden" />
        </form>
      </DialogContent>
    </Dialog>
  );
}
