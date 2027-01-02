import { botSettingsHref } from "@/lib/bots/settings-shared";
import { INBOX_DONE_HREF, TRUST_SETTINGS_HREF, WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";

type Query = Record<string, string | string[] | undefined>;

/** 旧「AI 协作中心」/studio 的各个页签 → 现在的页面。已发出的通知、卡片与书签还在用，筛选参数一并带过去 */
export function studioRedirect(query: Query): string {
  const one = (key: string) => [query[key]].flat()[0];
  const keep = (href: string, ...keys: string[]) => {
    const extra = new URLSearchParams(keys.flatMap((k) => (one(k) ? [[k, one(k)!]] : [])));
    return extra.size ? `${href}&${extra}` : href;
  };
  switch (one("tab")) {
    case "activity":
      return keep(INBOX_DONE_HREF, "source", "status");
    case "trust":
      return TRUST_SETTINGS_HREF;
    case "agents":
      return botSettingsHref({ kind: "ai" });
    default:
      return keep(WORKFLOW_TODO_HREF, "source", "module");
  }
}
