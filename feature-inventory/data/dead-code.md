# 疑似死代码清单

基线 `7552f19838dc2bcf2338199b672dfe9b5584c317`。由 `scripts/static-graph.mjs`（TypeScript 编译器 API 解析 import/export/动态 import/re-export，按 tsconfig paths 解析）与 `scripts/inventory.mjs` 生成。
「入口」不算死代码：Next.js 约定文件（page/layout/route/…）、`src/proxy.ts`、server 进程入口、scripts/、tests/、prisma/seed/、package.json 脚本引用的文件。

## 1. 零引用文件（10）

| 文件 | 功能 | 行数 | 说明 |
|---|---|---:|---|
| `src/lib/docs/whiteboard/text-align.test.ts` | docs-whiteboard | 509 | 测试文件放在 src/，`pnpm test` 只跑 tests/**，从未执行 |
| `src/components/orca/pair-node-dialog.tsx` | orca | 172 | 无任何 import |
| `src/components/pms/my-task-list.tsx` | pms-tasks | 97 | 无任何 import |
| `src/components/docs/database/property-dialogs.tsx` | docs-database | 57 | 无任何 import |
| `public/sw.js` | common | 24 | 误报：`src/lib/im/desktop-notify.ts` 用 URL 注册 Service Worker |
| `src/components/docs/database/toolbar-panels.tsx` | docs-database | 2 | 只剩再导出的兼容壳 |
| `src/components/docs/database/views/board-view.tsx` | docs-database | 2 | 只剩再导出的兼容壳 |
| `src/components/docs/database/views/calendar-view.tsx` | docs-database | 2 | 只剩再导出的兼容壳 |
| `src/components/docs/database/views/gallery-view.tsx` | docs-database | 2 | 只剩再导出的兼容壳 |
| `src/components/docs/database/views/table-view.tsx` | docs-database | 2 | 只剩再导出的兼容壳 |

## 2. 只被测试引用的文件（2）

- `src/lib/base/core/index.ts`（base）← tests/base/core-engine.test.ts
- `src/lib/orca/v3/checkout-input.ts`（orca）← tests/orca/v3-droid-review-fixes.test.ts

## 3. 无人引用的导出（生产代码与测试都不 import，且本文件内也不再引用）：102 个

另有 333 个导出只被测试 import、750 个导出只在本文件内使用（export 关键字多余，不算死代码）。

- **orca**（37）：`components/orca/pair-node-dialog.tsx:44 PairNodeDialog`、`components/orca/workbench/bot-item-drawer.tsx:48 itemWorkerSummary`、`components/orca/workbench/orca-workbench.tsx:25 WorkbenchNav`、`components/orca/workbench/parts.tsx:70 Hairline`、`lib/orca/im-dm.ts:144 isOrcaConversationAllowed`、`lib/orca/redact.ts:148 assertSafeOrcaIdentifier`、`lib/orca/redact.ts:156 isSafeRemoteName`、`lib/orca/session-chat.ts:156 publishOrcaSessionsClosed`、`lib/orca/task-takeover.ts:19 noteTaskBotTransition`、`lib/orca/types.ts:41 ITEM_STATUS_META`、`lib/orca/v3/access.ts:75 ownsHost`、`lib/orca/v3/access.ts:77 ownsBot`、`lib/orca/v3/chat-state.ts:39 isInactiveOrClosedChatState`、`lib/orca/v3/chats-view.ts:15 isClosedChatState`、`lib/orca/v3/dto.ts:13 OrcaActiveWorker`、`lib/orca/v3/dto.ts:14 OrcaActiveAgent`、`lib/orca/v3/dto.ts:15 OrcaInstanceStrip`、`lib/orca/v3/dto.ts:24 BotItemDTO`、`lib/orca/v3/dto.ts:27 SessionRow`、`lib/orca/v3/dto.ts:28 SessionDetail`、`lib/orca/v3/ingest.ts:29 isInstanceOnline`、`lib/orca/v3/ingest.ts:29 ORCA_INSTANCE_ONLINE_WINDOW_MS`、`lib/orca/v3/ingest.ts:29 ORCA_V2_INSTANCE_ONLINE_WINDOW_MS`、`lib/orca/v3/ingest.ts:265 BridgeSyncV3Payload`、`lib/orca/v3/legacy-fold.ts:419 reorganizeLegacyViews`、`lib/orca/v3/types.ts:56 OrcaAttentionItemDTO`、`lib/orca/v3/types.ts:56 OrcaOverviewCountsDTO`、`lib/orca/v3/types.ts:57 DispatchHostOptionDTO`、`lib/orca/v3/types.ts:57 ResolvedDispatchHost`、`lib/orca/v3/types.ts:58 HostSelectionCandidate`、`lib/orca/v3/types.ts:58 HostSelectionEvaluated`、`lib/orca/v3/types.ts:58 HostSelectionResult`、`lib/orca/v3/types.ts:58 HostSelectReasonCode`、`lib/orca/v3/types.ts:58 HostNotReadyReason`、`lib/orca/v3/view-helpers.ts:49 normalizeItemQuestions`、`lib/orca/v3/view-helpers.ts:55 isSettledWorkerState`、`lib/orca/v3/view-helpers.ts:59 isFailedWorkerState`
- **docs-database**（13）：`components/docs/database/cells.tsx:2 OptionPill`、`components/docs/database/cells.tsx:3 CellEditorProps`、`components/docs/database/db-menu-helpers.ts:133 formatDatabaseCellText`、`components/docs/database/property-dialogs.tsx:10 PropertyEditorDialog`、`components/docs/database/toolbar-panels.tsx:2 FilterPanel`、`components/docs/database/toolbar-panels.tsx:2 SortPanel`、`components/docs/database/toolbar-panels.tsx:2 FieldsPanel`、`components/docs/database/views/board-view.tsx:2 BoardView`、`components/docs/database/views/calendar-view.tsx:2 CalendarView`、`components/docs/database/views/gallery-view.tsx:2 GalleryView`、`components/docs/database/views/table-view.tsx:2 TableView`、`lib/docs/database/types.ts:2 DocumentKind`、`lib/docs/database/types.ts:150 effectiveType`
- **pms-tasks**（7）：`components/pms/my-task-list.tsx:34 MyTaskList`、`components/pms/task-actions.tsx:52 buildTaskAiPrompt`、`components/pms/task-actions.tsx:54 computeQuickDueDates`、`components/pms/task-actions.tsx:56 normalizeDueDateStr`、`components/pms/task-actions.tsx:57 taskDetailPath`、`components/pms/task-actions.tsx:58 TaskMenuHandlers`、`components/pms/task-actions.tsx:61 TaskMenuOptions`
- **docs**（6）：`components/docs/buttons.tsx:11 NewPageButton`、`components/docs/buttons.tsx:51 NewDatabaseButton`、`components/docs/buttons.tsx:81 NewWhiteboardButton`、`components/docs/doc-peek-panel.tsx:78 refreshDocSummary`、`components/docs/trash-actions.tsx:108 TrashRowActions`、`lib/docs/content.ts:61 collectCommentIds`
- **common**（5）：`components/ui/dialog.tsx:10 DialogClose`、`components/ui/menu.tsx:165 PopoverClose`、`components/ui/page.tsx:305 Divider`、`lib/action.ts:10 ActionError`、`lib/format.ts:45 toDateTimeInput`
- **im**（4）：`app/(app)/messages/actions.ts:267 fetchMessages`、`components/im/time.ts:16 dayLabel`、`components/im/time.ts:24 sameDay`、`lib/im/queries.ts:32 MemberRow`
- **ai-core**（4）：`app/(app)/messages/ai-actions.ts:64 fetchAiChatContextAction`、`app/(app)/settings/ai/proactive-actions.ts:48 getProactiveViewByBotAction`、`lib/ai/shared.ts:362 AiChatCommandName`、`lib/ai/tools/index.ts:48 AiToolUser`
- **mobile**（4）：`components/mobile/use-mobile-layout.ts:33 TAB_ROOTS`、`lib/mobile-bridge.ts:75 openMobileNotificationSettings`、`lib/mobile-bridge.ts:280 cancelMobileUpdate`、`lib/mobile.ts:5 MOBILE_UA_MARK`
- **auth**（3）：`lib/auth/scope-guard.ts:51 canAccessApproval`、`lib/auth/scope-guard.ts:69 assertProjectAccess`、`lib/auth/scope-guard.ts:78 assertTaskAccess`
- **webhook-bots**（3）：`lib/im/webhook-outbound.ts:10 TRIGGER_MODES`、`lib/im/webhook-run-config.ts:7 AGENT_PRESETS`、`lib/im/webhook-run-config.ts:7 MODEL_SUGGESTIONS`
- **ai-studio**（2）：`lib/ai/studio/shared.ts:71 PAGE_ID_MAX`、`lib/ai/studio/shared.ts:223 AI_STUDIO_WIDTH`
- **orca-catalog**（2）：`lib/im/orca-catalog-shared.ts:184 effortLabel`、`lib/im/orca-catalog-sync.ts:98 SnapshotInput`
- **finance**（1）：`app/(app)/finance/actions.ts:118 renameAccount`
- **workbench**（1）：`app/(app)/work/actions.ts:48 setRailWebPin`
- **im-task-cards**（1）：`components/im/task-source-chip.tsx:49 invalidateTaskSource`
- **ai-proactive**（1）：`lib/ai/agent-proactive-shared.ts:21 PROACTIVE_DEDUP_KEY_MAX`
- **ai-capabilities**（1）：`lib/ai/model-capabilities.ts:35 isExtraCapability`
- **browser**（1）：`lib/browser/url.ts:316 extractPinnedWebBookmarks`
- **crm**（1）：`lib/crm/queries.ts:15 getCustomerOptions`
- **erp**（1）：`lib/erp/params.ts:1 SearchParams`
- **shell**（1）：`lib/nav.ts:148 PRODUCT_ICON`
- **pms**（1）：`lib/pms/utils.ts:50 DUE_BUCKETS`
- **storage**（1）：`lib/storage/index.ts:8 StorageObject`
- **wms**（1）：`lib/wms/params.ts:15 withParams`

## 4. 没有静态调用方的 API 端点（25）

按字面路径在前端、桥接脚本、移动/桌面壳里搜索（模板字符串里的 `${…}` 段按通配处理）。URL 由函数拼出来的（例如 Base 的 `baseTableUrls`、pdf.js 的资源前缀）会被误报，需要人工复核：

| 端点 | 功能 | 方法 | 复核结论 |
|---|---|---|---|
| `/api/ai/agents/[id]` | ai-core | PUT | 前端走 Server Action；JSON API 是给外部调用的（AGENTS.md 有记载） |
| `/api/ai/embeddings` | ai-capabilities | POST | 对外能力接口（OpenAI 兼容），仓库内无调用方 |
| `/api/ai/rerank` | ai-capabilities | POST | 对外能力接口（OpenAI 兼容），仓库内无调用方 |
| `/api/base/[app]/[table]/fields` | base | PATCH | 误报：`createBaseTableClient` 拼接 URL 调用 |
| `/api/base/[app]/[table]/query` | base | POST | 误报：`createBaseTableClient` 拼接 URL 调用 |
| `/api/base/[app]/[table]/rows/[rowId]` | base | PATCH | 误报：`createBaseTableClient` 拼接 URL 调用 |
| `/api/base/[app]/[table]/rows/bulk` | base | POST | 误报：`createBaseTableClient` 拼接 URL 调用 |
| `/api/docs/databases/[id]/relation-targets` | docs-database | GET | 误报：`createDocTableClient` 以 `/api/docs/databases/${id}` 为前缀拼接 |
| `/api/docs/databases/[id]/relations` | docs-database | POST | 误报：`createDocTableClient` 以 `/api/docs/databases/${id}` 为前缀拼接 |
| `/api/orca/bots/[id]/grants` | orca | GET POST DELETE | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/bots/[id]/topics` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/bots/items/reply` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/projects/[projectId]/bot-members` | orca | GET POST DELETE | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/projects/logical/[id]/bind` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/sessions/[id]/create-task` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/sessions/[id]/export-doc` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/sessions/[id]/reply` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/tasks/[taskId]/bind-item` | orca | POST | 确认：没有对应的 Server Action，前端也不调用；`bindBotItemToTask` 只能经这个 REST 端点使用（只有测试调用） |
| `/api/orca/tasks/[taskId]/consult` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/tasks/[taskId]/dispatch` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/tasks/[taskId]/item-reply` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/tasks/[taskId]/plan` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/tasks/[taskId]/pr` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/orca/tasks/[taskId]/recover` | orca | POST | 确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用 |
| `/api/pdfjs/[...path]` | docs-files | GET | 误报：pdf.js 资源前缀 `/api/pdfjs/` |

## 5. 生产代码里没有直接读写的表（0）

无。

## 6. 没有被代码检查的权限点（0）

无：42 个权限点在 permissions.ts 之外都至少有一处检查。

## 7. 没有导航入口也没有任何字面链接指向的页面（0）

无。
