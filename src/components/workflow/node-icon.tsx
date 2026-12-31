import { Braces, CircleDot, ClipboardList, Code, Database, Globe, Package, Play, Plug, Repeat, Sparkles, Split, Stamp, Timer, Workflow, type LucideIcon } from "lucide-react";
import type { WorkflowNodeType } from "@/lib/workflow/core/types";

const ICONS: Record<WorkflowNodeType, LucideIcon> = {
  start: Play,
  end: CircleDot,
  condition: Split,
  loop: Repeat,
  ai: Sparkles,
  transform: Braces,
  action: ClipboardList,
  approval: Stamp,
  skill: Package,
  mcp: Plug,
  http: Globe,
  js: Code,
  sql: Database,
  delay: Timer,
  subflow: Workflow,
};

export function NodeIcon({ type, className }: { type: WorkflowNodeType; className?: string }) {
  const Icon = ICONS[type];
  return <Icon className={className} strokeWidth={1.75} aria-hidden />;
}
