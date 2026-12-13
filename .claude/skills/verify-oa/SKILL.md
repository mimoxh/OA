---
name: verify-oa
description: "Launch, drive and verify the OA suite (oa-suite: Next.js web UI + Hocuspocus collab + realtime ws) like a user, leaving evidence. Use to prove an OA change works in the running app (login, IM, approvals, PMS tasks, docs), to reproduce a UI bug end-to-end, or to screenshot OA pages. Starts its own isolated instance; never drives an existing one."
---

# verify-oa

Prove OA behaviour by running an **instance** of the real app and driving it through the browser the way a user would, then keeping **evidence**. One helper, `scripts/oa-verify.mjs`, does everything; run it with Node 22+ from the repo root (any OS):

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs <prereq|launch|doctor|drive|sql|status|cleanup|selftest> [--slot N]
```

Every command prints exactly one JSON document on stdout and exits non-zero on failure; errors are JSON too (`{"ok": false, "error": …}`, exit 1, or 2 for bad arguments). Progress, child output and stack traces go to stderr or the evidence logs. `--slot` (or `OA_VERIFY_SLOT`) must be an integer from 0 to 6213, so the slot's ports fit below 65536; the default is 0.

The sequence is always: **prereq → launch → doctor → drive → (read evidence) → cleanup**. Run cleanup after every launch, including failed ones and failed drives.

## Surface

The surface this skill drives is the **web UI** at `/login`, `/messages`, `/work`, `/oa/*`, `/pms/*`, `/docs/*`, together with the two sidecar servers it needs: `server/collab.ts` (Hocuspocus, docs co-editing) and `server/realtime.ts` (ws: IM fan-out, presence, typing). The browser is Chrome, Edge or Chromium, controlled over CDP by `scripts/lib/cdp.mjs`. The repo has no Playwright or Cypress, so this driver has no dependencies; it uses the same approach as `mobile/tools/cdp.mjs`.

These other surfaces exist but this skill does not drive them:

- **Tauri desktop** (`desktop/`) and **Capacitor Android** (`mobile/`) wrap the same web UI. Android WebView can be driven with `mobile/tools/cdp.mjs` over adb (debug builds only).
- **NAS/Docker standalone** (`server/standalone/main.ts`, `scripts/docker/`, `deploy/`) is the production shape: one gateway port with `/collab` and `/rt` WebSocket proxies.
- **Machine APIs**: webhook bots (`/api/im/webhooks`), MCP (`/api/ai/mcp`), Orca bridge (`/api/orca/bridge`, `scripts/orca/oa-orca-bridge.mjs`). These are plain HTTP and need their own keys and pairing tokens.

What the feature journeys touch is listed in [`features/README.md`](features/README.md).

## Prerequisites

A cold checkout (a fresh clone, no `.env`, no `DATABASE_URL`) takes the same two steps on every machine:

```sh
pnpm install --frozen-lockfile --ignore-scripts
node .agents/skills/verify-oa/scripts/oa-verify.mjs prereq --fix
```

All checks must be `ok`: Node ≥ 22, `node_modules`, every `better-sqlite3@*` copy loads, Prisma client generated, browser found. `prereq` without `--fix` only checks.

- Install scripts stay off because the plain `pnpm install` fails on clean machines in two ways: the root `postinstall` (`prisma generate`) needs `DATABASE_URL` and stops with `PrismaConfigEnvError`, and `better-sqlite3@13` runs `node-gyp`, which needs Python. `prereq --fix` does the scripts' work instead: it fetches each `better-sqlite3` prebuilt binary with `prebuild-install` and runs `prisma generate` with a placeholder `DATABASE_URL` that generate never opens.
- If the browser check fails, set `OA_VERIFY_BROWSER` to a Chromium-based executable.

## Launch

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs launch --slot 0
```

Launch always starts from an empty data directory. It refuses to start if the slot already has state, if `.next-verify-slot<N>` already exists, or if any of its ports has a listener. Steps:

1. Create `.verify-instances/slot<N>/` (the instance state), `.next-verify-slot<N>/` (the Next dist dir) and `.verify-artifacts/slot<N>-<timestamp>/` (the evidence). The first two get an ownership marker, `.verify-owner.json`, carrying this launch's id; cleanup deletes only directories whose marker matches.
2. Register the slot in `.verify-instances/repo-files.json` and take the checkout's typegen lock (`.verify-instances/repo-files.lock`). The first slot in the registry snapshots `tsconfig.json` and `next-env.d.ts`, because `next dev` typegen rewrites both to include the dist dir. A second launch in the same checkout waits here until the first one is ready.
3. Run `prisma db push`, then `prisma/seed/index.ts`, then `prisma/seed/im.ts`, which are `pnpm db:push`, `db:seed` and `db:seed:im`. Each step must exit 0. The node binaries are called directly because pnpm's pre-run dependency check re-installs on machines where the install script fails.
4. Run the seed check (read-only SQL): at least 10 users, `admin@demo.com` active, at least 4 approval flows, at least 3 group chats.
5. Start `tsx server/collab.ts`, `tsx server/realtime.ts` and `next dev --port <web> --hostname 127.0.0.1`. They are detached, logs go to the evidence `logs/`, and each PID is recorded together with its OS start time (its **fingerprint**). A process whose fingerprint the OS does not report gets a warning in the output, and cleanup will refuse to kill it.
6. Run the readiness gate (all must hold):
   - collab and realtime `/health` return `ok:true` **and `redis:false`**, so the instance has not joined a shared bus;
   - `GET /login` returns 200 and contains `登录协作空间` and the demo-account hint, which shows the web server reads **this** seeded DB;
   - anonymous `GET /api/realtime-token` returns 401;
   - every listener on the slot's ports is a descendant of a recorded PID;
   - a real browser login as `admin@demo.com` through the `/login` form succeeds, and the session cookie is saved for doctor.

   A process answering on a port is not "ready" until this whole gate passes.
7. Record what typegen wrote to `tsconfig.json` and `next-env.d.ts`, check that it is only verify typegen (include entries and the route-types import for a `.next-verify-slot*` dir), and release the typegen lock.
8. On success it prints `status: "ready"` with `baseUrl`, ports, seed counts, health and timings (about 30 s warm on Win2; the first `next dev` compile can take minutes). The demo password is printed as `[redacted]`; it is `123456` for every seed account (see `features/login-workbench.md`). On failure it tears down what it started, keeps the evidence and logs, and exits 1.

**Isolation**, per slot `N` (base port `3400 + 10·N`):

| Resource | Value | Shared with other instances? |
| --- | --- | --- |
| web / collab / realtime / browser CDP | `base`, `base+1`, `base+2`, `base+3`, all bound to 127.0.0.1 | no |
| DB | `.verify-instances/slotN/oa.db` (`DATABASE_URL`) | no |
| Next build dir | `.next-verify-slotN` (`NEXT_DIST_DIR`) | no |
| Session cookie | `oa_session_verifyN` (`SESSION_COOKIE_NAME`) and a random `AUTH_SECRET` per launch | no |
| Attachments / uploads | `.verify-instances/slotN/{attachments,uploads}` | no |
| Redis, S3, LiveKit, ICE servers, desktop `OA_*` settings | set to `""` in the child environment, which the app reads as "not configured" | no shared bus |
| `COLLAB_PUBLIC_URL`, `REALTIME_PUBLIC_URL`, `COLLAB_HTTP_URL`, `NEXT_PUBLIC_*_URL` | this slot's `127.0.0.1` addresses (the token routes read the `*_PUBLIC_URL` first) | no |
| `node_modules`, `src/generated/prisma`, `tsconfig.json`, `next-env.d.ts` | the checkout's own files | **yes**; the last two are restored by cleanup |
| Host Orca catalog (`orca agent installed`, model catalog DB) | read-only probe by `/api/im/webhooks/orca-catalog` | **yes, read-only** |
| AI proactive scheduler in realtime | runs as in dev | outbound only if an AI provider is configured; the demo seed configures none |

The isolation has to survive the app's own env loading. `dotenv/config` (collab, realtime, the seeds, `prisma.config.ts`) and Next's loader never override a variable that is already set, even to `""`. So every shared setting is set explicitly rather than deleted, and any other shared-looking key (`REDIS_*`, `S3_*`, `LIVEKIT_*`, `COLLAB_*`, `REALTIME_*`, `NEXT_PUBLIC_*`, `SESSION_COOKIE*`, `STORAGE_*`, `OA_*`, …) found in the checkout's `.env`, `.env.local`, `.env.development` or `.env.development.local` is set to `""` as well. The selftest proves this with a `.env` carrying a fake `REDIS_URL`.

Two slots can run side by side from one checkout. **Do not point this skill at an existing OA instance** (a developer's `pnpm dev` on :3000, the NAS, a desktop bundle): doctor fails `port:*` because the listeners are not ours, and drive refuses non-ready slots. Only one driver runs per instance: `drive` takes `.verify-instances/slotN/drive.lock` and refuses while another drive holds it or the slot's browser is still alive.

## Doctor

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs doctor --slot 0
```

Doctor is read-only and answers "is this instance worth driving?" (`verdict: "drivable"`, exit 0). Run it after launch, before every drive session, and first whenever anything behaves oddly. It writes a copy to `<evidence>/doctor-<ts>.json`. It checks:

| Check | Meaning when it fails | Action |
| --- | --- | --- |
| `status` | launch did not reach ready | read `logs/setup.log`, `logs/web.log`; cleanup, relaunch |
| `process:*` | a recorded PID died, was reused, or has no fingerprint | cleanup, relaunch |
| `port:*` | a listener on our port is not in our process tree | someone else owns the port: cleanup, use another `--slot` |
| `collab:health`, `realtime:health` | sidecar down, or `redis:true` (joined a shared bus) | relaunch; check the env |
| `web:/login` | web not serving this DB | relaunch |
| `code:head` | HEAD moved since launch | relaunch; collab/realtime run without watch |
| `code:worktree` | the staged diff, the unstaged diff or an untracked file's content changed since launch (content hashes, so a second edit to an already-modified file counts) | web hot-reloads, sidecars do not: relaunch if `server/` or `src/lib/` changed |
| `db:admin` | demo admin missing, inactive or wrong password | relaunch (the seed is the source of truth) |
| `auth:session` | saved cookie rejected, or the token points at another realtime port | relaunch |
| `auth:realtime-ws` | realtime rejects a token minted by web (secret mismatch) | relaunch |

## Drive

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive <journey> --slot 0 [--headed]
```

A **journey** is an ES module under `scripts/journeys/` (or any path) exporting `default async function (ctx)`. `drive` starts a private headless browser with a fresh profile on the slot's CDP port, connects only after checking that every listener on that port is the browser it just started (by fingerprint), runs the journey, closes everything, writes `result.json` and exits 0 only on `status: "pass"`. Each CDP request times out after 120 s, and a dropped connection fails every pending request at once, so a crashed browser ends the drive instead of hanging it. These journeys exist and pass on a fresh slot:

| Journey | Feature file |
| --- | --- |
| `login-workbench` | [features/login-workbench.md](features/login-workbench.md) |
| `im-send-message` | [features/im-messages.md](features/im-messages.md) |
| `oa-approval` | [features/oa-approvals.md](features/oa-approvals.md) |
| `pms-create-task` | [features/pms-tasks.md](features/pms-tasks.md) |
| `docs-collab-page` | [features/docs.md](features/docs.md) |

`ctx` gives you:

- `page`: the primary browser tab (anonymous until you log in).
- `login(email?, password?)`: logs in through the `/login` form; defaults to `admin@demo.com` and the demo password.
- `actor(name, email)`: a second user in an isolated browser context, already logged in. Use it to observe realtime and collab from another account.
- `sql(select, params)`: read-only query on the instance DB (SELECT, WITH or PRAGMA only). Tables are Prisma model names, quoted: `"Message"`, `"ApprovalInstance"`.
- `save(file, data)`: writes into the journey's evidence dir.
- `fact(key, value)`: records a value into `result.json` (ids, counts).
- `assert(cond, msg)`: fails the journey and records the assertion in the steps log.
- `ports`, `baseUrl`, `evidenceDir`.

Page actions all produce trusted CDP input at the element's centre and log each step:

- `goto(path)`
- `click(loc)`
- `fill(loc, text, { secret? })`: click, select all, type, then verify the value.
- `type(text, { secret? })`: IME-style insert into the focused element.
- Text typed into a password-like field (`type=password`, or a name, id or autocomplete with pass, secret, token or otp) is written to `steps.jsonl` as `[redacted]`. Pass `{ secret: true }` for anything else sensitive.
- `press("Enter" | "Escape" | "Tab" | "ArrowDown" | …)`
- `selectOption(loc, optionText)`: keyboard arrows on a native `<select>`.
- `waitFor(loc, { state: "visible" | "hidden" })`, `waitForText(text)`, `waitForUrl(regex)`
- `text(loc)`, `count(css)`, `eval(expr)`
- `shot(name)`
- `cookies()`

Locators, in order of preference:

| Form | Matches | OA examples |
| --- | --- | --- |
| `css=…` with a route, data attribute or name | the most stable handle | `css=a[href='/work']`, `css=[data-decision-bar]`, `css=input[name=email]`, `css=.im-composer` |
| `aria=…` | `aria-label` or `title` | `aria=新建`, `aria=发送文件`, `aria=新建任务` |
| `label=…` | the form control under a `Field`/`Label` with that text (a trailing `*` is ignored) | `label=审批标题`, `label=负责人` |
| `text=…` / `text~=…` | visible text, exact or contains; resolves to the enclosing button or link | `text=提交审批`, `text~=<unique message>` |
| `… >> nth=K` | the K-th visible match | |

Rules a journey must follow:

- **Change state only through the UI.** `eval` is for reads and assertions. Never set values, call server actions, or write SQL to change state.
- **Use unique content** (a timestamp in titles and message text), so journeys can re-run on the same instance and assertions find exactly one row.
- When a label is ambiguous, prefer a route or data handle (e.g. `工作台` exists both as `/work` on the rail and as `/oa` in the OA sidebar).
- **Assert inside the right region.** A count over the whole page passes even when the part under test is gone. Scope to the section, row or dialog that the feature owns, and match exact values on rows that did not exist before the action (record the ids first).

To write a new journey, copy the closest existing one, read the feature file for its handles and gotchas, and run it against a fresh slot until it passes. Then add or extend the feature file.

## Evidence

Evidence lives in `.verify-artifacts/` (git-ignored, never deleted by this skill):

```
.verify-artifacts/slot0-<launch-ts>/
  launch.json                 instance metadata, seed counts, readiness timings (secret omitted)
  logs/{setup,web,collab,realtime,browser}.log
  launch-login/               the readiness login: steps and network (no screenshots)
  doctor-<ts>.json            every doctor run
  journeys/<ts>-<journey>/
    result.json               pass/fail, error, facts, code version (HEAD + dirty files + content hashes), browser version
    steps.jsonl               every goto/click/fill/press/assert, with the URL and the screenshot path; passwords as [redacted]
    screens/NN-<name>.png     before, action and after states
    network.jsonl             every non-GET request (server actions) and every HTTP ≥ 400 or failed load
    console.jsonl             console errors/warnings and page exceptions
    db-*.json                 side-effect rows read back from SQLite
    actor-<name>/…            the same files for the second user
  cleanup.json                what was killed, refused, restored and removed
.verify-artifacts/selftest-<ts>.json   every selftest run
```

Secrets stay out of evidence: launch output and `steps.jsonl` carry no passwords. The per-launch `AUTH_SECRET` and the saved session cookie live only in `.verify-instances/slotN/`, which cleanup deletes.

The standard of proof is:

- **Real user path.** UI clicks and keys only. No internal setters, no test-only endpoints, and no seed or SQL writes after launch.
- **Action and result.** Screenshot the state before, the filled form or typed input, and the state after. A last screen alone is not proof.
- **Side effects, not just pixels.** Read back the rows the action must write (`Message`, `ApprovalInstance`/`ApprovalTask`/`Notification`, `Task`, `Document.text`/`ydoc`). Where the feature fans out, show another user receiving it (realtime, collab).
- **Mocks only where production already isolates.** These journeys use none: realtime, collab and the DB are the real servers.
- **Never trust a mode's name.** If you use a dry-run or test mode, confirm by observation (files, network log, DB rows, git refs) what it actually skipped.
- A journey whose seed lacks a precondition **fails**, and the reason goes into that feature's `Gotchas`. Never weaken a journey to make it pass.

Report evidence by absolute path, and quote `result.json`'s `status` and `facts`.

**What this stand-in proves.** It is a local dev stack, not the NAS/Docker deployment. The real target does these things that this stand-in skips, so they remain unverified until run there:

- `next build` with `NEXT_OUTPUT=standalone` instead of `next dev`;
- one gateway port proxying `/collab` and `/rt` instead of three ports;
- migrations with a `VACUUM INTO` backup instead of `db push`;
- an empty DB that redirects to `/setup` instead of demo seed data;
- a persistent `AUTH_SECRET` instead of a random one;
- container PUID/PGID handling;
- optional Redis.

## Cleanup

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs cleanup --slot 0
```

Cleanup takes these steps:

1. Kill the recorded processes (web, collab, realtime, any leftover browser) and their descendants, leaves first, one PID at a time. A process is killed only when its recorded and its current start fingerprint both exist and are equal; a descendant only when it started no earlier than its parent and its parent PID was not reused. Windows uses `taskkill /PID <pid> /F` per PID, never `/T`; POSIX sends SIGTERM, then SIGKILL to survivors. Nothing is ever killed by name.
2. A record without a fingerprint, or whose PID now belongs to another process, is **refused**: listed under `refused` with its PID, left running for a human, and cleanup exits 1.
3. Wait until the slot's ports are free. It reports any listener it cannot attribute instead of killing it.
4. Under the typegen lock, unregister the slot. When it is the last slot, restore `tsconfig.json` / `next-env.d.ts` atomically, but only a file that is byte-for-byte what our typegen wrote. Anything else is the user's content: it stays, and a warning says so.
5. Delete `.next-verify-slotN/` and `.verify-instances/slotN/` (DB, profiles, uploads, secret, session), each only if its ownership marker carries this launch's id. Directories are kept while a refused process or a port listener may still use them.
6. Confirm the evidence dir still exists and write `cleanup.json` into it.

It is safe to run twice. `ok:false` means read `warnings`. If `instance.json` was lost, cleanup takes the launch id from the state dir's marker. If processes still run without a record, find their PIDs with the OS tools, using the ports in `launch.json` and the command lines that contain `.next-verify-slotN` or the slot's ports. Kill only those PIDs, then run cleanup to remove the directories. A directory with no marker or another launch's marker is never deleted; remove it by hand once you know it is not in use.

## Helpers

All helpers live in `scripts/`. They are plain ESM with no dependencies beyond the repo's `node_modules` (better-sqlite3, bcryptjs), and they work on Windows, macOS and Linux.

| File | Role |
| --- | --- |
| `oa-verify.mjs` | CLI: `prereq [--fix]`, `launch`, `doctor`, `drive <journey> [--headed]`, `sql "<SELECT …>"`, `status`, `cleanup`, `selftest`; all take `--slot N` (or `OA_VERIFY_SLOT`) |
| `lib/instance.mjs` | slot layout and validation, isolated env, state file, read-only DB, code fingerprint |
| `lib/proc.mjs` | process listing with start fingerprints, port listeners (`netstat` / `lsof` / `ss`), owned-PID verification and kill |
| `lib/repo-files.mjs` | typegen registry and restore for `tsconfig.json` / `next-env.d.ts`, ownership markers |
| `lib/lock.mjs` | file locks (typegen per checkout, drive per slot); a lock whose holder died is taken over |
| `lib/cdp.mjs` | browser discovery (`OA_VERIFY_BROWSER` overrides), the `Page` driver, the locators |
| `lib/selftest.mjs` | the selftest fixtures |
| `journeys/*.mjs` | one runnable journey per mapped feature |
| `sync-claude-copy.mjs` | mirror this skill into `.claude/skills/verify-oa/`; `--check` compares sha256 per file and checks both frontmatters |

Ad-hoc read-only queries: `node .agents/skills/verify-oa/scripts/oa-verify.mjs sql "SELECT id, title, status FROM \"ApprovalInstance\" ORDER BY createdAt DESC LIMIT 5" --slot 0` (in PowerShell, escape the inner quotes as `""ApprovalInstance""`).

## Selftest

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs selftest
```

Run it after changing any helper. It needs no instance and no free slot. Each fixture builds a counter-example in a private temp dir and passes only when the skill handles it safely. Next to each negative case runs a positive control, so a check that always says "no" also fails. It exits 0 only when all fixtures pass, prints a JSON report, and keeps a copy in `.verify-artifacts/selftest-<ts>.json`.

| Fixture | Counter-example | Passes when |
| --- | --- | --- |
| B2 | `.claude/skills` is a junction (symlink on POSIX) to a directory outside the repo, holding a sentinel file | `sync-claude-copy.mjs` and `--check` both refuse (exit 2) and the sentinel survives |
| B3 | an instance record with a live PID and a `null` start fingerprint | `killOwnedTree` refuses and the process is still alive |
| M4 | a `.env` with a fake `REDIS_URL`, `S3_BUCKET`, `LIVEKIT_URL` and shared `*_PUBLIC_URL`s | the instance env, after `dotenv/config` and after `@next/env`, has those disabled and the slot's URLs |
| M5 | `next-env.d.ts` edited after our typegen; a `.next-verify-slot257` dir with no marker | the edit is kept, `tsconfig.json` is restored, the dir survives, both with warnings |
| M7 | the applicant has only an older notification linking to the instance | the result-notification check fails, and passes once the real result row exists |
| M10 | 工作台 without its 「工作空间应用」 section, other module links still on the page | the workbench check fails, and passes with the section present |
| m12 | the browser is killed while a CDP request is pending | the pending request and the next one are rejected at once instead of hanging |

The fixtures run the real code paths: the sync script as a child process, `killOwnedTree`, `instanceEnv` with both env loaders, the repo-files functions, and the journeys' exported checks (M10 in a headless browser), and the CDP driver against a real browser (m12). Commit `edaacfd` holds the logic as shipped in `f4c3eb4`, extracted into those same functions; selftest reports 0/6 there.

## Editing this skill

The source of truth is `.agents/skills/verify-oa/` (read by Codex, Devin and Antigravity). `.claude/skills/verify-oa/` is a generated byte-for-byte copy, because Claude Code reads only `.claude/skills/`. Edit files only under `.agents`, then:

```sh
node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs          # after every change: mirror, including deletions
node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs --check  # before handing off: must print MATCH and exit 0
```

`--check` also fails when either SKILL.md frontmatter does not start with `---`, lacks `name: verify-oa`, or has a `description` that is not one double-quoted string on one line. A plain description containing `: ` is invalid YAML, and Devin then skips the skill. The mirror refuses to copy a source with a bad frontmatter. Both modes refuse (exit 2) before writing anything when a symlink or junction sits anywhere between the repo root and either tree, or when a path resolves outside the repo.

The copy is plain files on purpose. A git symlink checks out as a short text file on Windows with `core.symlinks=false`, and a stub SKILL.md that points at `.agents` depends on the model reading a second file. Devin reads both directories, so any drift between them means Devin may load the stale one.
