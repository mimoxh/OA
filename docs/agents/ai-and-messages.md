# AI actions and messages: rules no check catches

Read this before you add an AI action, an AI entry point, or a query over conversations or messages.

- An AI action never deletes for good: it moves things to the recycle bin or leaves them alone. An action that moves money, converts a document into an order or publishes without a draft state is L3.
- A new way to run an agent goes through the gateway (`src/lib/ai/actions/gateway.ts`). Runs nobody is watching (`isUnattendedContext`) only leave PENDING cards, L1 included.
- The client sends pointers, never facts. Load titles and summaries on the server with the session user's rights, as `src/lib/ai/studio/page-context.ts` does.
- Messages and cards store a reference, not a title; the card resolves it with the reader's rights.
- A query over conversations or messages leaves out `studio: true` sessions and handles private Orca branches (`src/lib/orca/group-branch.ts`).
- Every path that binds a model provider to an agent checks `canBindAgentProvider`: system providers are for `settings:ai` only.
- Members manage every kind of bot at `/settings/bots`. Link there with `botSettingsHref` and to the model services with `AI_SERVICES_URL` (`src/lib/bots/settings-shared.ts`): `/settings/webhooks`, and `/settings/ai` without a tab, are permanent redirects.
- A message an AI bot sends unprompted (scheduled task, reminder, Hermes MCP push) goes through `src/lib/bots/push.ts`, which does the deduplication, the rate limit, the group join and the log. The caller decides who may send to whom first; a check that must still hold at delivery time goes in the target's `recheck`.
