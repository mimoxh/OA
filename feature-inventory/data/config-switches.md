# 配置开关与变体清单

基线 `7552f19838dc2bcf2338199b672dfe9b5584c317`。

## 1. 应用开关（运行时，表 AppSetting，「设置 · 应用管理」）

| 应用 | 默认 |
|---|---|
| docs（文档） | 启用 |
| oa（OA 办公） | 启用 |
| crm（CRM 客户） | 启用 |
| erp（ERP 企业资源） | 启用 |
| finance（财务） | **停用**（插件） |
| wms（WMS 仓储） | 启用 |
| tms（TMS 运输） | 启用 |
| pms（PMS 项目） | 启用 |
| orca（Orca 研发协同） | 启用 |

停用后的效果（代码核对）：页面 `requirePermission` 跳 `/app-disabled`（`src/lib/auth/dal.ts`）；Server Action `runAction` 拒绝（`src/lib/action.ts`）；AI 工具、搜索、引用卡片、Base 行源、业务群都检查 `getDisabledApps`。ERP 依赖 OA/WMS/TMS/财务（`src/lib/apps.ts` `APP_REQUIRES`）。

## 2. 环境变量（73 个，含部署脚本里的 shell 变量）

| 变量 | 引用文件数 | 功能 | .env.example 有记载 |
|---|---:|---|---|
| `AI_PROACTIVE_SCHEDULER` | 1 | realtime |  |
| `ANDROID_HOME` | 1 | mobile |  |
| `ANDROID_SDK_ROOT` | 1 | mobile |  |
| `ATT_DIR` | 1 | deploy |  |
| `ATTACHMENT_DIR` | 6 | deliverables, deploy, docs, pms-tasks | 是 |
| `AUTH_SECRET` | 3 | auth, deploy, webhook-bots | 是 |
| `BACKUP_DIR` | 1 | deploy |  |
| `COLLAB_HOST` | 1 | docs |  |
| `COLLAB_HTTP_URL` | 1 | docs |  |
| `COLLAB_PORT` | 3 | docs | 是 |
| `COLLAB_PUBLIC_URL` | 3 | deploy, docs |  |
| `DATA_DIR` | 1 | deploy |  |
| `DATABASE_URL` | 5 | common, deploy | 是 |
| `DB_DIR` | 1 | deploy |  |
| `DB_PATH` | 1 | deploy |  |
| `DB_RAW` | 1 | deploy |  |
| `ICE_SERVERS` | 1 | im-calls | 是 |
| `LIVEKIT_API_KEY` | 1 | im-calls | 是 |
| `LIVEKIT_API_SECRET` | 1 | im-calls | 是 |
| `LIVEKIT_URL` | 1 | im-calls | 是 |
| `LOCALAPPDATA` | 2 | mobile, orca-catalog |  |
| `MOBILE_RELEASE_DIR` | 3 | deploy, mobile |  |
| `NEXT_DIST_DIR` | 1 | other |  |
| `NEXT_OUTPUT` | 1 | other |  |
| `NEXT_PUBLIC_COLLAB_URL` | 1 | docs | 是 |
| `NEXT_PUBLIC_ICE_SERVERS` | 1 | im-calls |  |
| `NEXT_PUBLIC_REALTIME_URL` | 1 | realtime | 是 |
| `NEXT_TELEMETRY_DISABLED` | 1 | deploy |  |
| `NODE_ENV` | 2 | auth, webhook-bots |  |
| `OA_ATTACHMENTS_DIR` | 1 | deploy |  |
| `OA_BACKUP_DIR` | 1 | deploy |  |
| `OA_BIND` | 3 | deploy, desktop |  |
| `OA_CONTROL_TOKEN` | 1 | desktop |  |
| `OA_DATA_DIR` | 4 | deploy, desktop |  |
| `OA_DB_DIR` | 1 | deploy |  |
| `OA_ENV_FILE` | 1 | deploy |  |
| `OA_HOST_PORT` | 1 | deploy |  |
| `OA_IMAGE` | 1 | deploy |  |
| `OA_MIGRATIONS_DIR` | 1 | desktop |  |
| `OA_MOBILE_DIR` | 1 | deploy |  |
| `OA_PORT` | 3 | deploy, desktop |  |
| `OA_PUBLIC_BASE_URL` | 5 | desktop, mobile, orca, webhook-bots | 是 |
| `OA_UPLOADS_DIR` | 1 | deploy |  |
| `ORCA_RESOURCES_DIR` | 1 | orca-catalog |  |
| `ORCA_STALE_NOTIFIER` | 1 | realtime |  |
| `PGID` | 1 | deploy |  |
| `PNPM_VERSION` | 1 | deploy |  |
| `PORT` | 1 | deploy |  |
| `POSTGRES_DB` | 1 | deploy |  |
| `POSTGRES_PASSWORD` | 1 | deploy |  |
| `POSTGRES_USER` | 1 | deploy |  |
| `PUID` | 1 | deploy |  |
| `PUSH_DRIVERS` | 1 | push |  |
| `REALTIME_HOST` | 1 | realtime |  |
| `REALTIME_INTERNAL_URL` | 1 | realtime | 是 |
| `REALTIME_PORT` | 2 | realtime | 是 |
| `REALTIME_PUBLIC_URL` | 3 | deploy, realtime |  |
| `REDIS_URL` | 3 | docs, realtime | 是 |
| `S3_ACCESS_KEY_ID` | 1 | storage | 是 |
| `S3_BUCKET` | 1 | storage | 是 |
| `S3_ENDPOINT` | 1 | storage | 是 |
| `S3_FORCE_PATH_STYLE` | 1 | storage | 是 |
| `S3_REGION` | 1 | storage | 是 |
| `S3_SECRET_ACCESS_KEY` | 1 | storage | 是 |
| `SESSION_COOKIE_NAME` | 1 | auth |  |
| `SESSION_COOKIE_SECURE` | 2 | auth, deploy |  |
| `STORAGE_DRIVER` | 3 | deploy, storage | 是 |
| `STORAGE_LOCAL_DIR` | 4 | deploy, storage | 是 |
| `TARGET_GID` | 1 | deploy |  |
| `TARGET_UID` | 1 | deploy |  |
| `UPL_DIR` | 1 | deploy |  |
| `WEBHOOK_ALLOW_PRIVATE_NETWORK` | 3 | browser, desktop, webhook-bots | 是 |
| `WEBHOOK_ALLOWED_HOSTS` | 1 | webhook-bots | 是 |

## 3. 运行变体

| 变体 | 开关 | 位置 |
|---|---|---|
| Next standalone 输出（桌面一体包 / Docker） | `NEXT_OUTPUT=standalone` | `next.config.ts` |
| 多实例隔离构建目录 | `NEXT_DIST_DIR` | `next.config.ts` |
| 附件存储 local / S3 | `STORAGE_DRIVER`、`S3_*` | `src/lib/storage/` |
| 实时与协同的多实例（Redis 扇出） | `REDIS_URL` | `server/realtime.ts`、`server/collab.ts` |
| 推送驱动 | `PUSH_DRIVERS`（realtime；jpush / getui 只是未实现的桩） | `src/lib/push/drivers/` |
| 音视频 WebRTC P2P / LiveKit | `LIVEKIT_*`、`ICE_SERVERS` | `src/lib/rtc/provider.ts` |
| Agent 主动巡检调度器 | `AI_PROACTIVE_SCHEDULER` | `server/realtime.ts` |
| Orca 过期命令提醒 | `ORCA_STALE_NOTIFIER` | `server/realtime.ts` |
| 发行形态：Docker/NAS、Tauri 桌面、Android | 三套入口：`server/standalone`、`server/desktop`、`mobile/` | |
| 数据库：SQLite（Prisma db push）与桌面手写 SQL 迁移 | `desktop/migrations/*.sql`（37 个） | `scripts/desktop/migration.mjs` |

## 4. 定时器与调度（服务端 setInterval / 调度文件）

- `scripts/orca/oa-orca-bridge.mjs`（orca，setInterval×3）
- `server/realtime.ts`（realtime，setInterval×2）
- `src/lib/ai/agent-proactive-scheduler.ts`（ai-proactive，setInterval×1）
- `src/lib/orca/commands.ts`（orca，setInterval×1）

客户端轮询（浏览器里的 setInterval）：`src/app/(app)/me/notifications/notifications-client.tsx`、`src/app/(app)/oa/calendar/calendar-view.tsx`、`src/components/ai-studio/center/activity-panel.tsx`、`src/components/ai-studio/pending-count.ts`、`src/components/ai/action-card.tsx`、`src/components/ai/plan-card.tsx`、`src/components/call/call-overlay.tsx`、`src/components/desktop/desktop-topbar.tsx`、`src/components/im/voice-input-button.tsx`、`src/components/im/webhook-typing-indicator.tsx`、`src/components/orca/chat/bot-model-switcher.tsx`、`src/components/orca/chat/orca-bot-chat-view.tsx`、`src/components/orca/cockpit/cockpit-header.tsx`、`src/components/orca/orca-pending-count.ts`、`src/components/orca/session-reader.tsx`、`src/components/orca/task-orca-cockpit.tsx`、`src/components/orca/workbench/use-orca-resource.ts`、`src/components/realtime/provider.tsx`、`src/components/settings/ai-hermes-pair.tsx`、`src/components/shell/use-unread.ts`

## 5. 兼容层（legacy / 旧版 / 兼容 出现 ≥3 次的生产文件）

| 文件 | 功能 | 次数 |
|---|---|---:|
| `src/lib/ai/actions/catalog.ts` | ai-actions | 59 |
| `src/lib/orca/commands.ts` | orca | 45 |
| `src/lib/orca/v3/dispatch-host.ts` | orca | 38 |
| `src/lib/orca/bridge.ts` | orca | 29 |
| `src/lib/orca/v3/session-link.ts` | orca | 28 |
| `src/lib/orca/v3/ingest.ts` | orca | 27 |
| `src/lib/orca/service.ts` | orca | 19 |
| `src/lib/orca/v3/legacy-fold.ts` | orca | 19 |
| `src/lib/permissions.ts` | org-admin | 19 |
| `src/lib/orca/v3/usage-view.ts` | orca | 15 |
| `src/lib/orca/v3/write-actions.ts` | orca | 14 |
| `src/lib/orca/task-loop.ts` | orca | 10 |
| `scripts/orca/oa-orca-bridge.mjs` | orca | 8 |
| `src/lib/orca/v3/ui-shared.ts` | orca | 8 |
| `src/lib/ai/tools/index.ts` | ai-core | 7 |
| `src/lib/pms/space.ts` | pms | 7 |
| `src/lib/ai/admin.ts` | ai-core | 6 |
| `src/app/(app)/orca/page.tsx` | orca | 5 |
| `src/components/file-preview/bodies/pdf-body.tsx` | docs-files | 5 |
| `src/components/pms/project-orca-tab.tsx` | orca | 5 |
| `src/components/settings/ai-settings.tsx` | ai-core | 5 |
| `src/lib/docs/extract-text.ts` | docs-files | 5 |
| `src/lib/im/service.ts` | im | 5 |
| `src/lib/orca/ownership.ts` | orca | 5 |
| `src/lib/orca/v3/legacy-redirect.ts` | orca | 5 |
| `prisma/seed/im.ts` | other | 4 |
| `prisma/seed/modules/pms.ts` | other | 4 |
| `src/app/(app)/work/page.tsx` | workbench | 4 |
| `src/components/settings/role-editor.tsx` | org-admin | 4 |
| `src/lib/orca/v3/decision.ts` | orca | 4 |
| `src/lib/orca/v3/projects.ts` | orca | 4 |
| `src/components/settings/ai-capabilities.tsx` | ai-capabilities | 3 |
| `src/components/ui/avatar.tsx` | common | 3 |
| `src/lib/ai/client.ts` | ai-core | 3 |
| `src/lib/ai/model-registry.ts` | ai-capabilities | 3 |
| `src/lib/ai/rerank.ts` | ai-capabilities | 3 |
| `src/lib/ai/studio/center-shared.ts` | ai-studio | 3 |
| `src/lib/file-preview/kinds.ts` | docs-files | 3 |
| `src/lib/orca/v3/project-identity.ts` | orca | 3 |
| `src/lib/pms/park-independent-tasks.ts` | pms | 3 |
