"use client";

import { Blocks, Pause, Play, Trash2 } from "lucide-react";
import { deleteWorkflowSkillAction, setWorkflowSkillEnabledAction } from "@/app/(app)/settings/workflow/actions";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { SKILL_KIND_LABELS, SKILL_STATUS, type SkillOptions, type WorkflowSkillView } from "@/lib/workflow/connect/skills-shared";
import { EditSkillButton } from "./skill-form";
import { SkillHistoryButton } from "./skill-history";

type Props = { skill: WorkflowSkillView; options: SkillOptions };

function RowActions({ skill: s, options }: Props) {
  const { run, pending } = useAction();
  const setEnabled = (enabled: boolean) => run(() => setWorkflowSkillEnabledAction(s.id, enabled), { success: enabled ? "Skill 已启用" : "Skill 已停用" });
  return (
    <div className="flex flex-wrap items-center justify-end gap-0.5 md:flex-nowrap">
      <SkillHistoryButton skill={s} options={options} />
      {/* 保存后按新的修订重建表单 */}
      <EditSkillButton key={s.revision} skill={s} options={options} />
      {s.enabled ? (
        <ConfirmButton variant="ghost" size="xs" danger title={`停用「${s.name}」？`} description="停用后，使用它的流程步骤会失败，已发布的版本也一样。可以随时重新启用。" confirmText="停用" onConfirm={() => setEnabled(false)}>
          <Pause className="size-3.5" />
          停用
        </ConfirmButton>
      ) : (
        <Button variant="ghost" size="xs" disabled={pending} onClick={() => setEnabled(true)}>
          <Play className="size-3.5" />
          启用
        </Button>
      )}
      {s.usedBy > 0 ? (
        <Button variant="ghost" size="xs" disabled title="有流程的草稿或版本在使用，只能停用">
          <Trash2 className="size-3.5" />
          删除
        </Button>
      ) : (
        <ConfirmButton variant="ghost" size="xs" danger title={`删除「${s.name}」？`} description="全部修订会一并删除，无法恢复。" confirmText="删除" onConfirm={() => run(() => deleteWorkflowSkillAction(s.id), { success: "Skill 已删除" })}>
          <Trash2 className="size-3.5" />
          删除
        </ConfirmButton>
      )}
    </div>
  );
}

const statusOf = (s: WorkflowSkillView) => (s.enabled ? "enabled" : "disabled");
const kindOf = (s: WorkflowSkillView) => (s.content ? SKILL_KIND_LABELS[s.content.kind] : "内容无法识别");

function UsedBy({ skill: s }: { skill: WorkflowSkillView }) {
  return (
    <>
      <span className="font-mono">{s.usedBy}</span>
      {s.outdated > 0 && (
        <span className="ml-1.5 text-[12.5px] text-ink-3">
          <span className="font-mono">{s.outdated}</span> 个可升级
        </span>
      )}
    </>
  );
}

export function SkillList({ skills, options }: { skills: WorkflowSkillView[]; options: SkillOptions }) {
  if (!skills.length) return <EmptyState icon={<Blocks />} title="还没有 Skill" description="把常用的提示词、接口请求、MCP 工具或 OA 动作配好参数，供多个流程复用" />;
  return (
    <>
      <MobileList>
        {skills.map((s) => (
          <MobileCard
            key={s.id}
            title={s.name}
            badge={<StatusBadge map={SKILL_STATUS} value={statusOf(s)} />}
            subtitle={s.description || undefined}
            meta={
              <>
                <MobileField label="类型">{kindOf(s)}</MobileField>
                <MobileField label="修订">
                  <span className="font-mono">r{s.revision}</span>
                </MobileField>
                <MobileField label="使用的流程">
                  <UsedBy skill={s} />
                </MobileField>
              </>
            }
          >
            <div className="mt-2 border-t border-line pt-2">
              <RowActions skill={s} options={options} />
            </div>
          </MobileCard>
        ))}
      </MobileList>
      <Table className="max-md:hidden">
        <THead>
          <TR>
            <TH>Skill</TH>
            <TH>状态</TH>
            <TH>类型</TH>
            <TH>修订</TH>
            <TH>使用的流程</TH>
            <TH className="text-right">操作</TH>
          </TR>
        </THead>
        <TBody>
          {skills.map((s) => (
            <TR key={s.id} data-workflow-skill={s.id}>
              <TD className="w-full max-w-0 min-w-52">
                <div className="truncate font-medium text-ink" title={s.name}>
                  {s.name}
                </div>
                {s.description && (
                  <div className="mt-0.5 truncate text-[12.5px] text-ink-3" title={s.description}>
                    {s.description}
                  </div>
                )}
              </TD>
              <TD>
                <StatusBadge map={SKILL_STATUS} value={statusOf(s)} />
              </TD>
              <TD className="whitespace-nowrap">{kindOf(s)}</TD>
              <TD className="whitespace-nowrap font-mono text-[12.5px]">r{s.revision}</TD>
              <TD className="whitespace-nowrap">
                <UsedBy skill={s} />
              </TD>
              <TD>
                <RowActions skill={s} options={options} />
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </>
  );
}
