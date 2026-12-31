"use client";

import { ArrowUpCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { pinSkill, pinnedRevision, skillPinProblem } from "@/lib/workflow/editor/skill-pin";
import { useDefinition, useEditor } from "./context";

const Revision = ({ value }: { value: number }) => <span className="font-mono text-ink-2">r{value}</span>;

/** Skill 节点固定的修订与最新修订。升级只改画布上的草稿，同一个 Skill 的节点一起改，保存并重新送审后才生效 */
export function SkillRevisionBadge({ node }: { node: Extract<WorkflowNode, { type: "skill" }> }) {
  const { store, canEdit, options } = useEditor();
  const definition = useDefinition();
  const { skillId } = node.config;
  const skill = options.skills.find((s) => s.id === skillId);
  if (!skill) return null;
  const pinned = pinnedRevision(node.config);
  if (pinned === undefined || pinned >= skill.revision) {
    return (
      <p className="text-xs text-ink-3" data-skill-revision={pinned ?? "latest"}>
        {pinned === undefined ? (
          <>
            跟随最新修订 <Revision value={skill.revision} />
            ，提交发布时固定
          </>
        ) : (
          <>
            固定在 <Revision value={pinned} />
            ，已是最新
          </>
        )}
      </p>
    );
  }
  const problem = skillPinProblem(definition, skillId, skill.params);
  return (
    <div className="space-y-1.5" data-skill-revision={pinned}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3">
        <span>
          固定在 <Revision value={pinned} />
          ，最新 <Revision value={skill.revision} />
        </span>
        {canEdit && (
          <Button size="xs" disabled={!!problem} onClick={() => store.commit(pinSkill(store.definition, skillId, skill.revision))}>
            <ArrowUpCircle className="size-3" />
            升级到最新
          </Button>
        )}
      </div>
      <p className="text-xs text-ink-3">{problem ? `还不能升级：最新修订${problem}。按最新修订补齐参数后再升级。` : "升级后保存草稿并重新提交发布才会生效。"}</p>
    </div>
  );
}
