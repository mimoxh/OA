# Orca: rules no check catches

Read this before you change `src/lib/orca`, `src/components/orca`, `src/app/api/orca` or `scripts/orca`, and before any other code shows a Bot, a task run, an Orca session or a machine to a user. Existing behaviour is pinned by `tests/orca`; the rules below are about code you add.

## Who may see what

- An Orca asset (machine, Bot, checkout, session) belongs to one user. Everyone else, super admins and `orca:admin` included, gets the same answer as for a missing id: 404 or an empty list, plus one `denied` audit on a write attempt. A Bot also opens to the people its owner granted it to.
- Decide Bot access with the capabilities in `ownership.ts` (`view` / `use` / `manage` / `grant`). Mounting a Bot on a project or assigning it a task grants nothing.
- Seeing a task, run or shared session is not seeing its Bot or its session. Pass Bot identity through `bot-identity.ts` (free text: `redactBotIdentityText`) and sessions through `canViewerAccessSessionRow` / `loadVisibleSessionRowIds`. When the row that would prove access is missing, hide.
- `orca:admin` does not open OA data: project and task metadata also needs `canSeeOaProject`.
- Raw remotes, intranet hosts and setup names are for the checkout's owner only. Other viewers get project identity from `loadVisibleProjectIdentities` / `bindingRepoDisplayName` (the `OrcaProject` row aggregates checkouts the viewer may not see) and text through the redactors in `remotes.ts`. Local filesystem paths never leave the server.
- Realtime events go to `orcaBotAudienceIds` / `taskRunEventAudienceIds`, not to all project members.
- A Bot's working status (`bot.status`, `botStatuses`) carries its name and user id. Push it to `botStatusRecipients` only, and pass whatever you read back through `visibleBotStatuses` (`im-dm.ts`): a grant can end while the Bot is still working.
- Private branch messages live in a hidden companion conversation. Return the public conversation id; a companion id answers 404.
- A chat attachment opens for people who can see a message that carries it (`canViewChatAttachment`). Finding no private branch does not make it public: deleting a machine deletes its `OrcaGroupBranch` rows and leaves the companion conversation and its messages behind.
- A native group chat belongs to its owner alone. A grant on a member Bot does not open it, and there is no super-admin path.

## Rows that look alive

- Deleting a machine leaves its `OrcaInstance` and `OrcaHostSetup` rows behind. Whatever lists, counts or names instances or checkouts drops them with `loadStaleInstanceIds` / `dropStaleInstanceRows` (`v3/session-link.ts`).
- A native group chat with no `OrcaNativeGroupMember` rows (seats) has left Orca. Read its Bots from the seats: `ConversationMember` can still hold Bots of removed machines.
- Deleting a machine deletes its Bots, their grants and their `OrcaBotVirtualUser` rows, but the Bot's `User` row stays. Match Orca users with `ORCA_VIRTUAL_USER_WHERE` (`ownership.ts`), which falls back to the Bot id in the email. A query that only looks at `orcaVirtualBot` takes a removed Bot for a person and shows it to everyone.
- Whatever shows group messages passes its rows through `maskRemovedOrcaBots` (`group-branch.ts`): a removed Bot keeps its messages and loses its name.

## Writes

- Authorise twice: before the write lock, and again inside `runSqliteImmediateTx` with `reloadFreshUserForTx`. Build names, briefs and commands from what you read inside the lock.
- Use the `tx` you were handed for every query in there. SQLite has one connection, so a root-client query lands inside whatever transaction is open.
- Send realtime events and wake calls after commit. Wrap the operation in `withDeferredDeniedAudits`, or the rollback erases the denied audit.
- A write that changes a `TaskOrcaRun` and enqueues a command goes through `runGuardedRunWrite` + `claimRunRound` (`task-loop.ts`), so a concurrent cancel or redispatch gives 409 `run_changed`. Follow-up commands take their target from `resolveRunCommandTarget`, not from the binding's default repository.

## Bridge script

- `scripts/orca/oa-orca-bridge.mjs` uploads whitelisted fields only. Its sensitive-text and installation-id rules are copies of `bot-model-shared.ts` and `v3/installation-id.ts`: change both sides.
