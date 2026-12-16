# Orca: rules no check catches

Read this before you change `src/lib/orca`, `src/components/orca`, `src/app/api/orca` or `scripts/orca`, and before any other code shows a Bot, a task run, an Orca session or a machine to a user. Existing behaviour is pinned by `tests/orca`; the rules below are about code you add.

## Who may see what

- An Orca asset (machine, Bot, checkout, session) belongs to one user. Everyone else, super admins and `orca:admin` included, gets the same answer as for a missing id: 404 or an empty list, plus one `denied` audit on a write attempt. A Bot also opens to the people its owner granted it to.
- Decide Bot access with the capabilities in `ownership.ts` (`view` / `use` / `manage` / `grant`). Mounting a Bot on a project or assigning it a task grants nothing.
- Seeing a task, run or shared session is not seeing its Bot or its session. Pass Bot identity through `bot-identity.ts` (free text: `redactBotIdentityText`) and sessions through `canViewerAccessSessionRow` / `loadVisibleSessionRowIds`. When the row that would prove access is missing, hide.
- `orca:admin` does not open OA data: project and task metadata also needs `canSeeOaProject`.
- Raw remotes, intranet hosts and setup names are for the checkout's owner only. Other viewers get project identity from `loadVisibleProjectIdentities` / `bindingRepoDisplayName` (the `OrcaProject` row aggregates checkouts the viewer may not see) and text through the redactors in `remotes.ts`. Local filesystem paths never leave the server.
- Realtime events go to `orcaBotAudienceIds` / `taskRunEventAudienceIds`, not to all project members.
- Private branch messages live in a hidden companion conversation. Return the public conversation id; a companion id answers 404.

## Rows that look alive

- Deleting a machine leaves its `OrcaInstance` and `OrcaHostSetup` rows behind. Whatever lists, counts or names instances or checkouts drops them with `loadStaleInstanceIds` / `dropStaleInstanceRows` (`v3/session-link.ts`).
- An ingest section is authoritative, and may remove rows, only when `complete.<section> === true`.

## Writes

- Authorise twice: before the write lock, and again inside `runSqliteImmediateTx` with `reloadFreshUserForTx`. Build names, briefs and commands from what you read inside the lock.
- Use the `tx` you were handed for every query in there. SQLite has one connection, so a root-client query lands inside whatever transaction is open.
- Send realtime events and wake calls after commit. Wrap the operation in `withDeferredDeniedAudits`, or the rollback erases the denied audit.
- A write that changes a `TaskOrcaRun` and enqueues a command goes through `runGuardedRunWrite` + `claimRunRound` (`task-loop.ts`), so a concurrent cancel or redispatch gives 409 `run_changed`. Follow-up commands take their target from `resolveRunCommandTarget`, not from the binding's default repository.

## Bridge script

- `scripts/orca/oa-orca-bridge.mjs` uploads whitelisted fields only. Its sensitive-text and installation-id rules are copies of `bot-model-shared.ts` and `v3/installation-id.ts`: change both sides.
- Look at its payload without contacting OA: `node scripts/orca/oa-orca-bridge.mjs --dry-run --print-payload inventory`.

## Redaction and tests

- In `remotes.ts`, `。` is read as a sentence period whenever it could be one, so an odd public domain may be over-redacted. That is intended; `tests/orca/v5-phase1-qa-round37.test.ts` is the spec.
- A test that dispatches with a made-up actor first writes the actor's permissions to the database with `syncActorRole` (`tests/orca/actor-role.ts`), because dispatch reloads the user.
