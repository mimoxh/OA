# AI actions and messages: rules no check catches

Read this before you add an AI action, an AI entry point, or a query over conversations or messages, and before you change a bot of any kind.

- An AI action never deletes for good: it moves things to the recycle bin or leaves them alone. An action that moves money, converts a document into an order or publishes without a draft state is L3.
- A new way to run an agent goes through the gateway (`src/lib/ai/actions/gateway.ts`). Runs nobody is watching (`isUnattendedContext`) only leave PENDING cards, L1 included. One exception: a published workflow version started by a schedule or an event executes an L1 action whose catalog entry says `unattendedL1`, even if it notifies other people, within the rate limits and circuit breaker in `src/lib/ai/actions/unattended.ts`. L2 and L3 always wait for the person the run acts as, incomplete run information falls back to PENDING, and trust policies never apply to workflow runs, manual ones included. Mark an action `unattendedL1` only if its L1 path returns an `undo`, and add its case to `tests/workflow/gateway-unattended.test.ts`.
- Actions in the `workflow` domain (`WORKFLOW_TOOL_ACTIONS`) operate on workflows themselves, so a workflow may never call them, reads included. They stay out of action nodes, plan steps and `unattendedL1`, and the gateway refuses them when the call comes from a workflow. A new action that edits, publishes or runs a workflow belongs in that domain.
- A workflow's OA action nodes carry `config.module`, taken from the action's `domain` in the catalog. Moving an action to another domain leaves stored nodes pointing at the wrong module, and `tests/workflow/action-modules.test.ts` fails on purpose. A new domain that workflows may use has to be added to `ACTION_MODULES` in `src/lib/workflow/core/action-modules.ts` (add only, never rename or remove). The module list in the `workflow_patch_draft` description and the generator's prompt comes from `actionModuleGuide`; the description is sent with every chat turn that has the tool, so keep it to action IDs.
- A trust switch (`AiTrustPolicy`, set at `/settings/ai?tab=trust`) skips the confirmation only when the target belongs to the user alone. The action's `prepare` says so with `ownTarget`; leaving it out means the user confirms every time. `im_send_message` is the one exception. A new action that should have a switch also needs an entry in `TRUST_SCOPES` (`src/lib/ai/actions/trust-shared.ts`).
- The gateway delivers cards and receipts through a `ReceiptSink` (`src/lib/ai/actions/receipt-sink.ts`): a chat posts a card, a workflow run uses the owner's inbox and has no conversation, a REST API call has none either and shows up under 「待我处理」 in the inbox (`/inbox?filter=todo`). Gate a write action's `available` on `hasReceiptChannel`, not on `ctx.chat`.
- The client sends pointers, never facts. Load titles and summaries on the server with the session user's rights, as `src/lib/ai/studio/page-context.ts` does.
- Messages and cards store a reference, not a title; the card resolves it with the reader's rights.
- A query over conversations or messages leaves out `studio: true` sessions and handles private Orca branches (`src/lib/orca/group-branch.ts`).
- Being a member of a conversation is not enough to see it: the row of a direct chat with an Orca Bot outlives the grant. Put `orcaAllowedConversationWhere` into the query, or ask `isOrcaDirectAllowed` about a single id (`src/lib/orca/im-dm.ts`), and AI actions list what `/messages` lists.
- Files reach a task through one action, `pms_add_task_attachments`, whatever the channel: in IM the history lists each image and file with its message id, in AI Studio the message carries the tokens of the files uploaded with it, and Hermes sends the contents in the MCP call. A new source is a new argument there; checking and writing stay in `src/lib/pms/task-attachments.ts` and `task-staged-media.ts`.
- File contents never go into a card, a draft or a plan. Turn them into upload tokens first, in `prepare` for a single action and in `stash` for a plan step. A token lasts one hour, so a card confirmed later fails and says so.
- A task attachment that points at a chat file stops being readable when its message is recalled. Every path that serves attachments asks `recalledAttachmentIds` first, the Orca bridge included.
- An upload that ends up on a task goes through `vetTaskUpload`, which runs the scanners registered with `registerAttachmentScanner`.

## Three ways into the workflow actions

Chat tools, the REST API and the Hermes MCP server all run `WORKFLOW_TOOL_ACTIONS` through the gateway. Permissions, risk levels, redaction, the "missing or not visible" error and the `ai_draft` audit entries come from there and must not differ. What does differ:

| | Chat tools | REST API (`src/app/api/workflow/**`) | Hermes MCP server (`src/lib/ai/mcp.ts`) |
| --- | --- | --- | --- |
| Who is calling | the person asking, in a chat with the assistant | the login cookie; writes must be same-origin | the profile's connection key plus the per-reply `oa_session` argument, which stands for the person asking |
| Which tools | those enabled on the assistant | all ten | those enabled on the assistant (`tools/list` shows the union for the profile) |
| `source` | `im`, `studio` | `api` | `mcp` |
| Risk level | sole owner's draft L1; new draft and shared draft L2; publish and run L3 | same | same |
| Trust policy on L2 | applies | never | never for these actions; other modules' L2 actions still honour it |
| Where to confirm | card in the chat, and the inbox | inbox (`/inbox?filter=todo`) | card in the chat, and the inbox |
| Draft revision | `baseRevision` | `If-Match` | `baseRevision` |
| Errors | text ending in the code, such as `（payload_forbidden）` | status and `code` | `isError` with the same text as chat |
| Extra audit entry | none | none | `ai_mcp` for each call, names only |

`restore` holds the whole previous draft. It is stored in `AiActionDraft.undoJson` for the undo and never goes into a result, a card or an audit entry, whichever way the call came in. `tests/workflow/mcp-server-tools.test.ts` runs the same operations through all three and compares them.

## Bots: Webhook, AI and Orca

- A bot is a `User` row with `isBot` plus exactly one extension: `WebhookConnector`, `AiAgent`, or `OrcaBotVirtualUser` pointing to an `OrcaBot`. Its id is the `User.id`. There is no registry table, and the two sets of push tables stay separate: both were considered and turned down.
- Kinds, runtimes, capabilities and the feature matrix (`BotKind`, `BotRuntime`, `BotCapability`, `BOT_FEATURES`) are in `src/lib/bots/bots-shared.ts`, which is safe to import on the client. Hermes is a runtime of the `ai` kind. Deleting a bot keeps its `User` row without an extension, and `botRuntimeOf` answers `deleted`: select both `webhookConnector` and `aiAgent`, or a live bot reads as deleted.
- Ask `src/lib/bots/access.ts` who may see or use a bot: `viewableBotUserWhere` for lists, search and pickers, `assertBotUsable` before a direct chat or a group invite, `botCapabilities` for the rest. It only joins the rules of the three kinds, and super admins have no bypass in any of them:
  - Webhook bots are strictly private. `createdById` is the only key, and there is no way to share one.
  - Every path that binds a model provider to an agent goes through `assertAgentProvider` or checks `canBindAgentProvider` (`src/lib/ai/admin.ts`): system providers are for `settings:ai` only. Provider choices in a form come from `loadAiSettings`, which already leaves them out for everyone else.
  - Orca Bots go through `accessibleBotWhere`, and a Bot id reaches a viewer only as a `VisibleBotId`. With the plugin off, no Orca table is read: check `isOrcaPluginEnabled` first, then import `src/lib/orca/ownership.ts` dynamically. The rest is in `docs/agents/orca.md`.
- A user's message reaches bots only through `dispatchBotMessage` (`src/lib/bots/dispatch.ts`), called by the four send actions in `src/app/(app)/messages/actions.ts`. Each adapter's `origins` says which of them trigger it, and the differences are intended. Messages written on a user's behalf (action gateway, task sharing) trigger no bot.
- The "working" status of Webhook and Orca bots lives in `src/lib/bots/status.ts` (client-safe part: `status-shared.ts`). It is held in the memory of one process. AI replies use the `ai.status` event instead.
- A message an AI bot sends unprompted (scheduled task, reminder, Hermes MCP push) goes through `deliverBotPush` or `sendBotPush` (`src/lib/bots/push.ts`), which does the deduplication, the rate limit, the group join and the log. `agentPushStore` and `hermesPushStore` adapt the two sets of tables. The caller decides who may send to whom first; a check that must still hold at delivery time goes in the target's `recheck`.
- Members manage every kind of bot at `/settings/bots`; `/settings/ai` holds only the model services. Link with `botSettingsHref` and `AI_SERVICES_URL` (`src/lib/bots/settings-shared.ts`). `/settings/webhooks`, and `/settings/ai` without a valid tab, are permanent redirects: keep them.
- Outside systems and clients already in use call these paths, so they stay as they are: `/api/im/webhooks/*`, `/api/ai/agents*`, `/api/ai/mcp`, `/api/ai/hermes/pair/**`, `/api/orca/bridge/**`, `/api/orca/bots/**`. Do not add `/api/bots/*`.
