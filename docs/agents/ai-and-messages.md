# AI actions and messages: rules no check catches

Read this before you add an AI action, an AI entry point, or a query over conversations or messages.

- An AI action never deletes for good: it moves things to the recycle bin or leaves them alone. An action that moves money, converts a document into an order or publishes without a draft state is L3.
- A new way to run an agent goes through the gateway (`src/lib/ai/actions/gateway.ts`). Runs nobody is watching (`isUnattendedContext`) only leave PENDING cards, L1 included.
- The client sends pointers, never facts. Load titles and summaries on the server with the session user's rights, as `src/lib/ai/studio/page-context.ts` does.
- Messages and cards store a reference, not a title; the card resolves it with the reader's rights.
- A query over conversations or messages leaves out `studio: true` sessions and handles private Orca branches (`src/lib/orca/group-branch.ts`).
- Every path that binds a model provider to an agent checks `canBindAgentProvider`: system providers are for `settings:ai` only.
- Text that is still being generated is rendered with `streaming`, so half a table or link does not flash as raw markup.

## Trying AI without a real model

Create a SYSTEM `OPENAI_COMPATIBLE` provider (`createProvider`, `allowPrivateNetwork: true`) that points at a local SSE mock, then an agent (`createAgent`), and open `/messages?to=<botUserId>`. For a webhook bot, `createWebhookBot` returns the inbound token; post replies to `/api/im/webhooks/<connectorId>/reply`.
