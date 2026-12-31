"use client";

import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import type { ActionOption } from "@/lib/workflow/definitions-shared";
import { NodeList } from "./node-list";

/** 手机上的流程内容，只读 */
export function WorkflowReadonlyList({ definition, actions }: { definition: WorkflowDefinition; actions: readonly ActionOption[] }) {
  return <NodeList definition={definition} actionLabel={(key) => actions.find((a) => a.key === key)?.label ?? key} />;
}
