<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Project notes (agents)

- Run node/pnpm/prisma from Windows PowerShell 7 (`pwsh`), not WSL: `better-sqlite3` is a native module.
- `pnpm dev` starts three processes: web :3000, collab (Hocuspocus) :1234, realtime (ws) :1235. Verify with `pnpm typecheck` and `pnpm lint`.
- Prisma 7 refuses destructive commands (`db:reset` / `--force-reset`) when an AI agent runs them; the user has to run those. Schema changes are additive via `pnpm db:push`; `pnpm db:seed:im` is idempotent (IM demo data + bot-card backfill + fixups).
- For E2E, use an isolated instance (`DATABASE_URL=file:./prisma/p1test.db`, `NEXT_DIST_DIR=.next-p1`, `SESSION_COOKIE_NAME=oa_session_p1`, separate ports). Afterwards run `git checkout -- tsconfig.json`, because typegen adds `.next-p1` includes to it.
- IM architecture and the Postgres / multi-instance notes are in `docs/DEVELOPMENT.md`.
- AI Unified Action Gateway: action catalog in `src/lib/ai/actions/catalog.ts` (shared by client and server; risk levels and `legacyAliases`). Zod schemas and prepare/execute live in `src/lib/ai/actions/domains/*`; the gateway (L1 direct execution + undo, L2 confirm, L3 strong confirm) is in `gateway.ts`. Business rules sit in the `next/*`-free services (`src/lib/{pms,crm,docs,inbox}/service.ts`, `src/lib/oa/calendar-service.ts`), which both the page `actions.ts` and the AI call. Tests are `tests/ai/action-gateway-*.test.ts` (shared fixture `tests/ai/gateway-fixture.ts`). Collab tests can start a real Hocuspocus on a random port via `createCollabServer({ port: 0 })` from `server/collab-server.ts`.
- On the macOS workspace, node/pnpm run natively in bash/zsh (no PowerShell needed).
- Browser E2E: cookies are scoped per host, not per port. Open the isolated instance as `http://127.0.0.1:<port>` and give it its own `SESSION_COOKIE_NAME`, so parallel instances on `localhost` cannot overwrite its session. Set `COLLAB_PUBLIC_URL` / `REALTIME_PUBLIC_URL` to the same host.
- Cloud-doc uploads: original files (`Document.kind = "file"`, metadata JSON in `content`, extracted text in `text`, history in `DocumentVersion`) are stored in `$ATTACHMENT_DIR/docs-files/<uuid>`. Code lives in `src/lib/docs/upload*.ts` / `extract*.ts`; tests are in `tests/docs/upload-import.test.ts`, with sample builders in `tests/docs/fixtures.ts`.
- AI Studio sidebar (#66 Phase 2): `AiStudioProvider` + `AiStudioPanel` in `src/components/ai-studio/` are mounted in `(app)/layout.tsx`. Toggle with Cmd/Ctrl + J, the TopBar button or the rail "AI" item; Cmd+K hands instructions over through `studio.run()`. Sessions are DIRECT conversations with `Conversation.studio = true`, kept out of the IM list, unread counts, search and push. Pages register `<RegisterPageContext entityType entityId />`; otherwise `inferPagePointer` derives the context from the route. The server re-checks permissions in `src/lib/ai/studio/page-context.ts` and never trusts client titles. `ai.changed` realtime events trigger `router.refresh()` so the canvas updates. Multi-step plans: `propose_action_plan` (domain `plan`) lives in `src/lib/ai/actions/{plan,plan-shared}.ts`, supports `{{$step.N.field}}` refs (fields declared in `AI_ACTION_OUTPUTS`), and renders as `ActionPlanCardView`. Tests are `tests/ai/{action-plan,studio-context,studio-shared,migration-0018}.test.ts`.
