"use client";

import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import type { EditorOptions } from "@/lib/workflow/definitions-shared";
import { nodeLabels } from "@/lib/workflow/editor/node-catalog";
import { NodeList } from "./node-list";

/** 手机上的流程内容，只读 */
export function WorkflowReadonlyList({ definition, options }: { definition: WorkflowDefinition; options: EditorOptions }) {
  return <NodeList definition={definition} labels={nodeLabels(options)} />;
}
