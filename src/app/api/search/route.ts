import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, getEnabledApps } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { moduleOfPermission } from "@/lib/apps";
import { viewableBotUserWhere } from "@/lib/bots/access";
import { BOT_KIND_TITLE, botKindOf } from "@/lib/bots/bots-shared";
import { branchesByCompanion, branchVisibleWhere, maskRemovedOrcaBots, viewerVisibleOrcaBotIds, visibleCompanionConversationWhere } from "@/lib/orca/group-branch";
import { orcaAllowedConversationWhere } from "@/lib/orca/im-dm";
import { HIDDEN_VISIBLE_BOT_ID } from "@/lib/orca/visible-bot-shared";
import { getRemarkMap } from "@/lib/im/remarks";
import type { SearchHit } from "@/components/shell/command-palette";
import { visibleSpaceWhere } from "@/lib/docs/access";
import { getTaskHref } from "@/lib/pms/links";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { STANDALONE_TASK_LABEL, taskCode, taskSearchWhere } from "@/lib/pms/task-project";
import { deliverableRowKey, loadDeliverableRowLabels, searchDeliverables } from "@/lib/base/server/deliverable-search";
import { searchDocsHybrid } from "@/lib/ai/doc-semantic-search";
import { searchOrcaForUser } from "@/lib/orca/service";
import { canSeeAllApprovals } from "@/lib/oa/visibility";
import {
  approvalScopeWhere,
  customerScopeWhere,
  opportunityScopeWhere,
  projectScopeWhere,
  purchaseScopeWhere,
  salesScopeWhere,
  transportScopeWhere,
} from "@/lib/auth/data-scope";

const LIMIT = 6;
/** 搜索框边输边搜：语义检索超过这个时间就先返回关键词结果 */
const DOC_SEMANTIC_BUDGET_MS = 2_500;

function snippet(text: string, q: string, len = 60) {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return text.slice(0, len);
  const start = Math.max(0, i - 20);
  return (start > 0 ? "…" : "") + text.slice(start, start + len).replace(/\s+/g, " ");
}

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ results: [] }, { status: 401 });
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 100);
  if (!q) return NextResponse.json({ results: [] });
  const enabled = await getEnabledApps();
  const can = (p: Parameters<typeof hasPermission>[1]) => {
    const app = moduleOfPermission(p);
    return hasPermission(user.permissions, p) && (!app || enabled.has(app));
  };
  const botWhere = await viewableBotUserWhere(db, user, { kinds: ["webhook", "ai"] });
  const tasks: Promise<SearchHit[]>[] = [];
  // 备注只属于当前用户：联系人 / 消息发送人既按原名也按备注匹配，展示时备注优先
  const remarks = await getRemarkMap(db, user.id);
  const lq = q.toLowerCase();
  const remarkIds = Object.entries(remarks)
    .filter(([, r]) => r.toLowerCase().includes(lq))
    .map(([id]) => id);
  const nameOf = (u: { id: string; name: string } | null | undefined) => (u ? (remarks[u.id] ?? u.name) : undefined);

  if (can("docs:view")) {
    // 关键词 + 语义 + Rerank 混合检索（只在当前用户可见的空间内）；没有嵌入模型或模型出错时与原来的关键词搜索一致
    tasks.push(
      searchDocsHybrid(db, user, q, {
        where: { deletedAt: null, isTemplate: false, space: visibleSpaceWhere(user) },
        limit: 8,
        signal: req.signal,
        budgetMs: DOC_SEMANTIC_BUDGET_MS,
      }).then((r) =>
        r.hits.map((d) => ({
          type: "doc",
          group: "文档",
          id: d.id,
          title: d.title || "无标题",
          subtitle:
            d.matchedBy === "semantic"
              ? `${d.spaceName} · 语义匹配：${(d.passage ?? d.text).replace(/^[^\n]*\n/, "").replace(/\s+/g, " ").slice(0, 48)}`
              : d.title.includes(q)
                ? d.spaceName
                : snippet(d.text, q),
          href: `/docs/${d.id}`,
          icon: d.icon ?? "📄",
        })),
      )
        // 只有请求被取消（继续输入）时才会走到这里：结果已无人接收
        .catch(() => []),
    );
  }
  if (can("oa:view")) {
    const approvalScope = await approvalScopeWhere(db, user, { all: canSeeAllApprovals(user) });
    tasks.push(
      db.approvalInstance
        .findMany({
          where: {
            OR: [{ title: { contains: q } }, { no: { contains: q } }],
            AND: [approvalScope],
          },
          select: { id: true, title: true, no: true },
          take: LIMIT,
        })
        .then((rows) => rows.map((r) => ({ type: "approval", group: "审批", id: r.id, title: r.title, subtitle: r.no, href: `/oa/approvals/${r.id}`, icon: "📝" }))),
      db.announcement
        .findMany({ where: { title: { contains: q } }, select: { id: true, title: true }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "announcement", group: "公告", id: r.id, title: r.title, href: `/oa/announcements/${r.id}`, icon: "📢" }))),
    );
  }
  if (can("crm:view")) {
    const [customerScope, opportunityScope] = await Promise.all([customerScopeWhere(db, user), opportunityScopeWhere(db, user)]);
    tasks.push(
      db.customer
        .findMany({
          where: { AND: [customerScope, { OR: [{ name: { contains: q } }, { code: { contains: q } }, { phone: { contains: q } }] }] },
          select: { id: true, name: true, code: true, industry: true },
          take: LIMIT,
        })
        .then((rows) => rows.map((r) => ({ type: "customer", group: "客户", id: r.id, title: r.name, subtitle: [r.code, r.industry].filter(Boolean).join(" · "), href: `/crm/customers/${r.id}`, icon: "🏢" }))),
      db.opportunity
        .findMany({ where: { AND: [opportunityScope, { name: { contains: q } }] }, select: { id: true, name: true, customer: { select: { name: true } } }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "opportunity", group: "商机", id: r.id, title: r.name, subtitle: r.customer.name, href: `/crm/opportunities/${r.id}`, icon: "💡" }))),
    );
  }
  if (can("erp:view")) {
    const [purchaseScope, salesScope] = await Promise.all([purchaseScopeWhere(db, user), salesScopeWhere(db, user)]);
    tasks.push(
      db.product
        .findMany({ where: { OR: [{ name: { contains: q } }, { sku: { contains: q } }] }, select: { id: true, name: true, sku: true }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "product", group: "产品", id: r.id, title: r.name, subtitle: r.sku, href: `/erp/products/${r.id}`, icon: "📦" }))),
      db.purchaseOrder
        .findMany({ where: { AND: [purchaseScope, { OR: [{ no: { contains: q } }, { supplier: { name: { contains: q } } }] }] }, select: { id: true, no: true, supplier: { select: { name: true } } }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "po", group: "采购订单", id: r.id, title: r.no, subtitle: r.supplier.name, href: `/erp/purchase/${r.id}`, icon: "🛒" }))),
      db.salesOrder
        .findMany({ where: { AND: [salesScope, { OR: [{ no: { contains: q } }, { customer: { name: { contains: q } } }] }] }, select: { id: true, no: true, customer: { select: { name: true } } }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "so", group: "销售订单", id: r.id, title: r.no, subtitle: r.customer.name, href: `/erp/sales/${r.id}`, icon: "🧾" }))),
      db.supplier
        .findMany({ where: { OR: [{ name: { contains: q } }, { code: { contains: q } }] }, select: { id: true, name: true, code: true }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "supplier", group: "供应商", id: r.id, title: r.name, subtitle: r.code, href: `/erp/suppliers/${r.id}`, icon: "🏭" }))),
    );
  }
  if (can("wms:view")) {
    tasks.push(
      db.inboundOrder
        .findMany({ where: { no: { contains: q } }, select: { id: true, no: true }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "inbound", group: "入库单", id: r.id, title: r.no, href: `/wms/inbound/${r.id}`, icon: "📥" }))),
      db.outboundOrder
        .findMany({ where: { no: { contains: q } }, select: { id: true, no: true }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "outbound", group: "出库单", id: r.id, title: r.no, href: `/wms/outbound/${r.id}`, icon: "📤" }))),
    );
  }
  if (can("tms:view")) {
    const transportScope = await transportScopeWhere(db, user);
    tasks.push(
      db.transportOrder
        .findMany({
          where: { AND: [transportScope, { OR: [{ no: { contains: q } }, { destination: { contains: q } }, { consignee: { contains: q } }] }] },
          select: { id: true, no: true, destination: true },
          take: LIMIT,
        })
        .then((rows) => rows.map((r) => ({ type: "transport", group: "运输单", id: r.id, title: r.no, subtitle: r.destination, href: `/tms/orders/${r.id}`, icon: "🚚" }))),
    );
  }
  if (can("pms:view")) {
    const [projectScope, taskScope] = await Promise.all([projectScopeWhere(db, user), taskVisibleWhere(db, user)]);
    tasks.push(
      db.project
        .findMany({ where: { AND: [projectScope, { OR: [{ name: { contains: q } }, { code: { contains: q } }] }] }, select: { id: true, name: true, code: true, icon: true }, take: LIMIT })
        .then((rows) => rows.map((r) => ({ type: "project", group: "项目", id: r.id, title: r.name, subtitle: "项目", href: `/pms/projects/${r.id}`, icon: r.icon }))),
      // 项目任务与独立任务（TSK-*）一起按任务可见范围检索；标题包含或编号精确命中
      db.task
        .findMany({
          where: { AND: [taskScope, taskSearchWhere(q)] },
          select: { id: true, no: true, title: true, projectId: true, project: { select: { name: true, code: true } } },
          orderBy: { updatedAt: "desc" },
          take: LIMIT,
        })
        .then((rows) =>
          rows.map((r) => ({
            type: "task",
            group: "任务",
            id: r.id,
            title: r.title,
            subtitle: r.project?.name ?? STANDALONE_TASK_LABEL,
            badge: taskCode(r),
            href: getTaskHref(r),
            icon: "✅",
          })),
        ),
    );
  }
  if (can("pms:view") || can("docs:view")) {
    // 交付物：每个单元格只出一条（最新版优先），按行级 ACL 过滤；点开直达所属任务 / 表格行并预览该版本。
    // 交付物不是云文档，不会出现在上面的「文档」分组与 /docs 目录里
    tasks.push(
      searchDeliverables(db, user, q, { limit: LIMIT, signal: req.signal, budgetMs: DOC_SEMANTIC_BUDGET_MS })
        .then(async ({ hits }) => {
          const labels = await loadDeliverableRowLabels(db, user, hits);
          return hits.map((h) => {
            const label = labels.get(deliverableRowKey(h));
            const row = label ? [label.rowCode, label.rowTitle].filter(Boolean).join(" ") : null;
            return {
              type: "deliverable",
              group: "交付物",
              id: h.versionId,
              title: [h.fileName, row].filter(Boolean).join(" · "),
              subtitle: [label?.tableName, h.isHistoricalMatch ? "历史版本命中" : null, h.snippet].filter(Boolean).join(" · "),
              badge: h.versionLabel,
              href: h.href,
              icon: "📎",
            };
          });
        })
        .catch((e) => {
          if (!req.signal.aborted) console.error("[search] deliverables", e);
          return [];
        }),
    );
  }
  if (can("orca:view")) {
    tasks.push(searchOrcaForUser(db, user, q, LIMIT).catch(() => []));
  }
  const viewerBots = await viewerVisibleOrcaBotIds(db, user.id);
  // v5 Phase 3：能看到的私密支线消息在群的伴生会话里（伴生会话没有成员），单独按「是公开群成员且能看到该 Bot」并入
  const companionWhere = visibleCompanionConversationWhere(user.id, viewerBots);
  const allowedByOrca = await orcaAllowedConversationWhere(db, user.id);
  tasks.push(
    db.message
      .findMany({
        where: {
          recalledAt: null,
          type: { not: "SYSTEM" },
          AND: [
            {
              OR: [
                { text: { contains: q } },
                { sender: { name: { contains: q } } },
                ...(remarkIds.length ? [{ senderId: { in: remarkIds } }] : []),
              ],
            },
            {
              OR: [
                {
                  conversation: {
                    studio: false,
                    members: { some: { userId: user.id } },
                    // Orca 原生群聊、Orca Bot 单聊：与 IM 中央门控同一规则
                    AND: [allowedByOrca],
                  },
                  // v5 #15：普通群里看不到的存量私密支线消息不进全局搜索
                  AND: [branchVisibleWhere(viewerBots)],
                },
                ...(companionWhere ? [{ conversation: companionWhere }] : []),
              ],
            },
          ],
        },
        select: {
          id: true,
          conversationId: true,
          seq: true,
          orcaBranchAnchorSeq: true,
          threadRootId: true,
          text: true,
          senderId: true,
          sender: { select: { id: true, name: true } },
          conversation: {
            select: {
              type: true,
              name: true,
              members: { where: { userId: { not: user.id } }, take: 1, select: { user: { select: { id: true, name: true } } } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: LIMIT,
      })
      .then(async (rawRows) => {
        await maskRemovedOrcaBots(db, rawRows);
        // 只命中已移除 Bot 名字的不算：搜得到就等于说出「Orca Bot」是谁
        const rows = rawRows.filter((m) => m.senderId !== HIDDEN_VISIBLE_BOT_ID || m.text.toLowerCase().includes(q.toLowerCase()));
        // 支线命中指向公开群、定位到锚点；群名取公开群
        const companions = await branchesByCompanion(db, rows.filter((m) => m.orcaBranchAnchorSeq != null).map((m) => m.conversationId));
        const publicIds = [...new Set([...companions.values()].map((b) => b.conversationId))];
        const publicNames = new Map(
          publicIds.length ? (await db.conversation.findMany({ where: { id: { in: publicIds } }, select: { id: true, name: true } })).map((c) => [c.id, c.name] as const) : [],
        );
        return rows.map((m) => {
          const branch = companions.get(m.conversationId);
          if (branch) {
            const conversationId = branch.conversationId;
            return {
              type: "message",
              group: "聊天消息",
              id: m.id,
              title: snippet(m.text, q, 64),
              subtitle: [nameOf(m.sender), publicNames.get(conversationId) ?? "群聊", m.threadRootId ? "话题回复" : null].filter(Boolean).join(" · "),
              href: m.threadRootId ? `/messages/${conversationId}?thread=${m.threadRootId}` : `/messages/${conversationId}?seq=${m.orcaBranchAnchorSeq}`,
              icon: "💬",
            };
          }
          const convName =
            m.conversation.type === "DIRECT"
              ? (nameOf(m.conversation.members[0]?.user) ?? "单聊")
              : (m.conversation.name ?? "群聊");
          return {
            type: "message",
            group: "聊天消息",
            id: m.id,
            title: snippet(m.text, q, 64),
            subtitle: [nameOf(m.sender), convName, m.threadRootId ? "话题回复" : null].filter(Boolean).join(" · "),
            href: m.threadRootId
              ? `/messages/${m.conversationId}?thread=${m.threadRootId}`
              : `/messages/${m.conversationId}?seq=${m.seq}`,
            icon: "💬",
          };
        });
      }),
    db.user
      .findMany({
        where: {
          active: true,
          isBot: false,
          OR: [{ name: { contains: q } }, { email: { contains: q } }, ...(remarkIds.length ? [{ id: { in: remarkIds } }] : [])],
        },
        select: { id: true, name: true, email: true, title: true },
        take: LIMIT,
      })
      .then((rows) =>
        rows.map((r) => ({
          type: "user",
          group: "成员",
          id: r.id,
          title: remarks[r.id] ?? r.name,
          subtitle: [remarks[r.id] ? r.name : null, r.title, r.email].filter(Boolean).join(" · "),
          href: hasPermission(user.permissions, "settings:members") ? `/settings/members?user=${r.id}` : `/messages?to=${r.id}`,
          icon: "👤",
        })),
      ),
    db.user
      .findMany({
        where: {
          AND: [
            botWhere,
            { OR: [{ name: { contains: q } }, { title: { contains: q } }, ...(remarkIds.length ? [{ id: { in: remarkIds } }] : [])] },
          ],
        },
        select: {
          id: true,
          name: true,
          title: true,
          isBot: true,
          webhookConnector: { select: { description: true } },
          aiAgent: { select: { provider: { select: { kind: true } } } },
        },
        take: LIMIT,
      })
      .then((rows) =>
        rows.map((r) => {
          const kind = botKindOf(r) ?? "webhook";
          return kind === "webhook"
            ? {
                type: "webhook_bot",
                group: "Webhook 机器人",
                id: r.id,
                title: remarks[r.id] ?? r.name,
                subtitle: [remarks[r.id] ? r.name : null, r.webhookConnector?.description ?? r.title ?? BOT_KIND_TITLE.webhook].filter(Boolean).join(" · "),
                href: `/messages?to=${r.id}`,
                icon: "🤖",
              }
            : {
                type: "ai_agent",
                group: "AI 助手",
                id: r.id,
                title: remarks[r.id] ?? r.name,
                subtitle: [remarks[r.id] ? r.name : null, BOT_KIND_TITLE[kind], r.title].filter(Boolean).join(" · "),
                href: `/messages?to=${r.id}`,
                icon: "✨",
              };
        }),
      ),
  );

  const results = (await Promise.all(tasks)).flat();
  return NextResponse.json({ results });
}
