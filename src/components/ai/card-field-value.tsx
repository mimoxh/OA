import Link from "next/link";
import { TaskFileLink } from "@/components/pms/task-file-link";
import type { CardField } from "@/lib/im/types";
import { isTaskAttachmentFileUrl } from "@/lib/pms/task-attachment-types";

const LINK_CLS = "text-link underline decoration-link/35 underline-offset-2 hover:decoration-link";

/** AI 动作卡、计划卡里一行字段的值：带链接时任务附件在页内预览，其他站内地址打开对应页面 */
export function CardFieldValue({ field }: { field: CardField }) {
  if (!field.href) return field.value;
  if (isTaskAttachmentFileUrl(field.href)) return <TaskFileLink href={field.href}>{field.value}</TaskFileLink>;
  return (
    <Link href={field.href} className={LINK_CLS}>
      {field.value}
    </Link>
  );
}
