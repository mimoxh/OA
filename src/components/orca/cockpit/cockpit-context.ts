/** 研发协同舱拆分面板共享的上下文类型与小工具。 */
import type { OrcaExecutionMode, OrcaMergeStrategy, ProjectOrcaDispatchOptionsDTO, TaskOrcaRunDTO } from "@/lib/orca/types";
import type { OrcaPlanQuestion } from "@/lib/orca/types";
import type { useAction } from "@/components/ui/use-action";
import { formatDateTime } from "@/lib/format";

export function fmtShort(iso: string | null | undefined) {
  return formatDateTime(iso);
}

export type DecisionPayload = {
  answers: { questionId: string; selected: string[]; note: string | null }[];
  extraFeedback: string | null;
};

/** 主组件一次性装配、各面板按需解构的共享上下文。 */
export type CockpitCtx = {
  taskId: string;
  runData: TaskOrcaRunDTO;
  pending: boolean;
  execAction: ReturnType<typeof useAction>["run"];
  reloadRun: () => Promise<void>;
  refresh: () => void;
  // 方案面板
  shownSpec: string | null;
  shownPlan: string | null;
  currentRevision: TaskOrcaRunDTO["planRevisions"][number] | null;
  isViewingLatestPlan: boolean;
  selectedPlanVer: number | null;
  setSelectedPlanVer: (v: number) => void;
  activeQuestions: OrcaPlanQuestion[];
  getPickedOptions: (q: OrcaPlanQuestion) => string[];
  toggleOption: (q: OrcaPlanQuestion, label: string) => void;
  questionNotes: Record<string, string>;
  setQuestionNotes: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  extraFeedback: string;
  setExtraFeedback: (v: string) => void;
  buildDecisionPayload: () => DecisionPayload;
  // PR 面板
  mergeStrategy: OrcaMergeStrategy;
  setMergeStrategy: (v: OrcaMergeStrategy) => void;
  changesOpen: boolean;
  setChangesOpen: React.Dispatch<React.SetStateAction<boolean>>;
  changesFeedback: string;
  setChangesFeedback: (v: string) => void;
  // 会诊面板
  consultBotId: string | null;
  setConsultBotId: (v: string | null) => void;
  consultPrompt: string;
  setConsultPrompt: (v: string) => void;
  projectBots: ProjectOrcaDispatchOptionsDTO["bots"];
  // 事件时间线 / 会话阅读
  eventsOpen: boolean;
  setEventsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  viewerSessionId: string | null;
  setViewerSessionId: (v: string | null) => void;
  sessionLinks: { label: string; id: string }[];
};

export type { OrcaExecutionMode };
