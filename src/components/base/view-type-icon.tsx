import { Calendar, ChartGantt, Kanban, LayoutGrid, Table2 } from "lucide-react";
import type { ViewType } from "@/lib/base/core/types";

export function ViewTypeIcon({ type, className = "size-3.5" }: { type: ViewType; className?: string }) {
  switch (type) {
    case "table":
      return <Table2 className={className} />;
    case "board":
      return <Kanban className={className} />;
    case "calendar":
      return <Calendar className={className} />;
    case "gallery":
      return <LayoutGrid className={className} />;
    case "gantt":
      return <ChartGantt className={className} />;
  }
}
