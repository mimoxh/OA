import {
  Braces,
  CalendarDays,
  CircleDot,
  ClipboardList,
  Code,
  ContactRound,
  Database,
  FileText,
  Globe,
  Handshake,
  ListChecks,
  MessagesSquare,
  Package,
  Play,
  Plug,
  Repeat,
  Sparkles,
  Split,
  SquareKanban,
  Stamp,
  Timer,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { kindKey, type NodeKind, type NodeKindKey } from "@/lib/workflow/editor/node-catalog";

const ICONS: Record<NodeKindKey, LucideIcon> = {
  start: Play,
  end: CircleDot,
  condition: Split,
  loop: Repeat,
  ai: Sparkles,
  transform: Braces,
  action: ClipboardList,
  "action:im": MessagesSquare,
  "action:docs": FileText,
  "action:calendar": CalendarDays,
  "action:oa": ListChecks,
  "action:pms": SquareKanban,
  "action:crm": Handshake,
  "action:org": ContactRound,
  approval: Stamp,
  skill: Package,
  mcp: Plug,
  http: Globe,
  js: Code,
  sql: Database,
  delay: Timer,
  subflow: Workflow,
};

/** kind 用 nodeKindOf(node) 取：同是 OA 动作，业务模块不同图标也不同 */
export function NodeIcon({ kind, className }: { kind: Pick<NodeKind, "type" | "module">; className?: string }) {
  const Icon = ICONS[kindKey(kind)];
  return <Icon className={className} strokeWidth={1.75} aria-hidden />;
}
