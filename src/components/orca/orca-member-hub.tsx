"use client";

import Link from "next/link";
import { ArrowRight, Bot, ExternalLink, FolderGit2, GitBranch, MessageSquareText, Star } from "lucide-react";
import { BOT_ROLE_META, type MemberBoundProjectCardDTO } from "@/lib/orca/types";
import { PROJECT_STATUS } from "@/lib/labels";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { SpotlightSurface } from "@/components/ui/spotlight";

function fmtTime(iso: string | null) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

/**
 * 普通项目成员（仅具备 orca:view，无 orca:admin）进入 /orca 时看到的视图：
 * 仅展示本人有权访问且已绑定 Orca 的 OA 开发项目快捷卡片，绝不渲染配对节点、原始仓库池、localPath、
 * 原始 Bot 池、Bot 全局 Items 或未共享私人会话。
 */
export function OrcaMemberHub({ projects }: { projects: MemberBoundProjectCardDTO[] }) {
  return (
    <>
      <TopBar crumbs={[{ label: "Orca 研发项目" }]} mobileTitle="Orca 研发" />
      <Page wide>
        <PageHeader
          icon={<GitBranch strokeWidth={1.75} />}
          title="我参与的 Orca 研发项目"
          description="以下为当前账号有权访问且已关联 Orca 仓库的 OA 开发项目，点击可进入项目的「代码与 Orca」研发面板。"
        />

        {projects.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 strokeWidth={1.6} />}
            title="暂无已绑定 Orca 的可见项目"
            description="当你参与的 OA 开发项目由管理员绑定 Orca 仓库后，将自动出现在这里。"
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3" data-orca-member-hub>
            {projects.map((p) => (
              <SpotlightSurface key={p.projectId} className="flex flex-col justify-between rounded-[10px] border border-line bg-white p-4">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <Link href={`/pms/projects/${p.projectId}?view=orca`} className="min-w-0 flex-1 group">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[12px] tabular-nums text-ink-3">{p.code}</span>
                        <StatusBadge map={PROJECT_STATUS} value={p.status as keyof typeof PROJECT_STATUS} />
                      </div>
                      <h3 className="mt-1 truncate text-[16px] font-semibold text-ink group-hover:underline">{p.name}</h3>
                    </Link>
                    <Link
                      href={`/pms/projects/${p.projectId}?view=orca`}
                      className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:text-ink"
                    >
                      进入
                      <ArrowRight className="size-3.5" />
                    </Link>
                  </div>

                  {/* 绑定仓库摘要（零 localPath） */}
                  <div className="mt-3 space-y-1.5 border-t border-line pt-3">
                    {p.repos.map((r) => (
                      <div key={r.id} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                        <Badge color={r.hostOnline ? "green" : "gray"} className="text-[11.5px]">
                          {r.displayName}
                        </Badge>
                        {r.currentBranch && <code className="font-mono text-[11px] text-ink-3">@{r.currentBranch}</code>}
                        {r.webUrl && (
                          <a
                            href={r.webUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ml-auto inline-flex items-center gap-0.5 text-[11.5px] text-link hover:underline"
                          >
                            仓库
                            <ExternalLink className="size-3" />
                          </a>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* 挂载的专职 Bot 团队 */}
                  {p.bots.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {p.bots.map((b) => (
                        <span
                          key={b.id}
                          className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-0.5 text-[11.5px] text-ink-2"
                        >
                          <Bot className="size-3 text-ink-4" />
                          <span>{b.name}</span>
                          {b.isPrimary && <Star className="size-2.5 fill-current text-[var(--dot-violet)]" />}
                          <span className="text-ink-4">· {BOT_ROLE_META[b.roleTag].label}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-line pt-2.5 text-[12px] text-ink-3">
                  <span className="inline-flex items-center gap-1">
                    <MessageSquareText className="size-3.5 text-ink-4" />
                    已共享会话 <span className="font-mono font-medium tabular-nums text-ink">{p.sharedSessionCount}</span>
                  </span>
                  <span className="font-mono text-[11.5px] tabular-nums text-ink-4">同步 {fmtTime(p.lastSyncedAt)}</span>
                </div>
              </SpotlightSurface>
            ))}
          </div>
        )}
      </Page>
    </>
  );
}
