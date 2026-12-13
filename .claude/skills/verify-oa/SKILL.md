---
name: verify-oa
description: Launch, drive and verify the OA suite (oa-suite: Next.js web UI + Hocuspocus collab + realtime ws) like a user, leaving evidence. Use to prove an OA change works in the running app (login, IM, approvals, PMS tasks, docs), to reproduce a UI bug end-to-end, or to screenshot OA pages. Starts its own isolated instance; never drives an existing one.
---

# verify-oa

Prove OA behaviour by running an **instance** of the real app and driving it through the browser the way a user would, then keeping **evidence**. One helper, `scripts/oa-verify.mjs`, does everything; run it with Node 22+ from the repo root (any OS):

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs <prereq|launch|doctor|drive|sql|status|cleanup> [--slot N]
```

Every command prints JSON on stdout (progress on stderr) and exits non-zero on failure. Commands default to `--slot 0`.

The sequence is always: **prereq → launch → doctor → drive → (read evidence) → cleanup**. Run cleanup after every launch, including failed ones and failed drives.

## Surface

The surface this skill drives is the **web UI** at `/login`, `/messages`, `/work`, `/oa/*`, `/pms/*`, `/docs/*`, together with the two sidecar servers it needs: `server/collab.ts` (Hocuspocus, docs co-editing) and `server/realtime.ts` (ws: IM fan-out, presence, typing). The browser is Chrome, Edge or Chromium, controlled over CDP by `scripts/lib/cdp.mjs`. The repo has no Playwright or Cypress, so this driver has no dependencies; it uses the same approach as `mobile/tools/cdp.mjs`.

These other surfaces exist but this skill does not drive them:

- **Tauri desktop** (`desktop/`) and **Capacitor Android** (`mobile/`) wrap the same web UI. Android WebView can be driven with `mobile/tools/cdp.mjs` over adb (debug builds only).
- **NAS/Docker standalone** (`server/standalone/main.ts`, `scripts/docker/`, `deploy/`) is the production shape: one gateway port with `/collab` and `/rt` WebSocket proxies.
- **Machine APIs**: webhook bots (`/api/im/webhooks`), MCP (`/api/ai/mcp`), Orca bridge (`/api/orca/bridge`, `scripts/orca/oa-orca-bridge.mjs`). These are plain HTTP and need their own keys and pairing tokens.

What the feature journeys touch is listed in [`features/README.md`](features/README.md).

## Prerequisites

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs prereq          # read-only check
node .agents/skills/verify-oa/scripts/oa-verify.mjs prereq --fix    # fetch missing sqlite binary, run prisma generate
```

All six checks must be `ok`: Node ≥ 22, `node_modules`, every `better-sqlite3@*` copy loads, Prisma client generated, browser found.

- On a fresh checkout, run `pnpm install --frozen-lockfile` first. **On a Windows box without Python (e.g. Win2)** that install fails: pnpm runs `node-gyp` for `better-sqlite3@13` even though the package ships prebuilds. Use `pnpm install --frozen-lockfile --ignore-scripts` instead, then `prereq --fix`. The fix runs `prebuild-install` for `better-sqlite3@12.11.1` (the copy `@prisma/adapter-better-sqlite3` loads) and runs `prisma generate`.
- If the browser check fails, set `OA_VERIFY_BROWSER` to a Chromium-based executable.

## Launch

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs launch --slot 0
```

Launch always starts from an empty data directory. It refuses to start if the slot already has state or any of its ports has a listener. Steps:

1. Create `.verify-instances/slot<N>/` (the instance state) and `.verify-artifacts/slot<N>-<timestamp>/` (the evidence).
2. Snapshot `tsconfig.json` and `next-env.d.ts`, because `next dev` typegen rewrites both to include the dist dir.
3. Run `prisma db push`, then `prisma/seed/index.ts`, then `prisma/seed/im.ts`, which are `pnpm db:push`, `db:seed` and `db:seed:im`. Each step must exit 0. The node binaries are called directly because pnpm's pre-run dependency check re-installs on machines where the install script fails.
4. Run the seed check (read-only SQL): at least 10 users, `admin@demo.com` active, at least 4 approval flows, at least 3 group chats.
5. Start `tsx server/collab.ts`, `tsx server/realtime.ts` and `next dev --port <web> --hostname 127.0.0.1`. They are detached, logs go to the evidence `logs/`, and each PID is recorded together with its OS start time.
6. Run the readiness gate (all must hold):
   - collab and realtime `/health` return `ok:true`;
   - `GET /login` returns 200 and contains `登录协作空间` and the demo-account hint, which shows the web server reads **this** seeded DB;
   - anonymous `GET /api/realtime-token` returns 401;
   - every listener on the slot's ports is a descendant of a recorded PID;
   - a real browser login as `admin@demo.com` / `123456` through the `/login` form succeeds, and the session cookie is saved for doctor.

   A process answering on a port is not "ready" until this whole gate passes.
7. On success it prints `status: "ready"` with `baseUrl`, ports, seed counts and timings (about 35 s warm on Win2; the first `next dev` compile can take minutes). On failure it tears down what it started, keeps the evidence and logs, and exits 1.

**Isolation**, per slot `N` (base port `3400 + 10·N`):

| Resource | Value | Shared with other instances? |
| --- | --- | --- |
| web / collab / realtime / browser CDP | `base`, `base+1`, `base+2`, `base+3`, all bound to 127.0.0.1 | no |
| DB | `.verify-instances/slotN/oa.db` (`DATABASE_URL`) | no |
| Next build dir | `.next-verify-slotN` (`NEXT_DIST_DIR`) | no |
| Session cookie | `oa_session_verifyN` (`SESSION_COOKIE_NAME`) and a random `AUTH_SECRET` per launch | no |
| Attachments / uploads | `.verify-instances/slotN/{attachments,uploads}` | no |
| Redis / S3 / LiveKit / inherited `NEXT_PUBLIC_*`, `REALTIME_*`, `OA_*` env | stripped from the child environment | no shared bus |
| `node_modules`, `src/generated/prisma`, `tsconfig.json`, `next-env.d.ts` | the checkout's own files | **yes**; the last two are restored by cleanup |
| Host Orca catalog (`orca agent installed`, model catalog DB) | read-only probe by `/api/im/webhooks/orca-catalog` | **yes, read-only** |
| AI proactive scheduler in realtime | runs as in dev | outbound only if an AI provider is configured; the demo seed configures none |

Two slots can run side by side from one checkout. **Do not point this skill at an existing OA instance** (a developer's `pnpm dev` on :3000, the NAS, a desktop bundle): doctor fails `port:*` because the listeners are not ours, and drive refuses non-ready slots. Only one driver runs per instance; `drive` refuses while that slot's browser is alive.

## Doctor

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs doctor --slot 0
```

Doctor is read-only and answers "is this instance worth driving?" (`verdict: "drivable"`, exit 0). Run it after launch, before every drive session, and first whenever anything behaves oddly. It writes a copy to `<evidence>/doctor-<ts>.json`. It checks:

| Check | Meaning when it fails | Action |
| --- | --- | --- |
| `status` | launch did not reach ready | read `logs/setup.log`, `logs/web.log`; cleanup, relaunch |
| `process:*` | a recorded PID died or was reused | cleanup, relaunch |
| `port:*` | a listener on our port is not in our process tree | someone else owns the port: cleanup, use another `--slot` |
| `collab:health`, `realtime:health` | sidecar down, or `redis:true` (joined a shared bus) | relaunch; check the env |
| `web:/login` | web not serving this DB | relaunch |
| `code:head` | HEAD moved since launch | relaunch; collab/realtime run without watch |
| `code:worktree` | uncommitted changes differ from launch | web hot-reloads, sidecars do not: relaunch if `server/` or `src/lib/` changed |
| `db:admin` | demo admin missing, inactive or wrong password | relaunch (the seed is the source of truth) |
| `auth:session` | saved cookie rejected, or the token points at another realtime port | relaunch |
| `auth:realtime-ws` | realtime rejects a token minted by web (secret mismatch) | relaunch |

## Drive

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive <journey> --slot 0 [--headed]
```

A **journey** is an ES module under `scripts/journeys/` (or any path) exporting `default async function (ctx)`. `drive` starts a private headless browser with a fresh profile, runs the journey, closes everything, writes `result.json` and exits 0 only on `status: "pass"`. These journeys exist and pass on a fresh slot:

| Journey | Feature file |
| --- | --- |
| `login-workbench` | [features/login-workbench.md](features/login-workbench.md) |
| `im-send-message` | [features/im-messages.md](features/im-messages.md) |
| `oa-approval` | [features/oa-approvals.md](features/oa-approvals.md) |
| `pms-create-task` | [features/pms-tasks.md](features/pms-tasks.md) |
| `docs-collab-page` | [features/docs.md](features/docs.md) |

`ctx` gives you:

- `page`: the primary browser tab (anonymous until you log in).
- `login(email?, password?)`: logs in through the `/login` form; defaults to `admin@demo.com` / `123456`.
- `actor(name, email)`: a second user in an isolated browser context, already logged in. Use it to observe realtime and collab from another account.
- `sql(select, params)`: read-only query on the instance DB (SELECT, WITH or PRAGMA only). Tables are Prisma model names, quoted: `"Message"`, `"ApprovalInstance"`.
- `save(file, data)`: writes into the journey's evidence dir.
- `fact(key, value)`: records a value into `result.json` (ids, counts).
- `assert(cond, msg)`: fails the journey and records the assertion in the steps log.
- `ports`, `baseUrl`, `evidenceDir`.

Page actions all produce trusted CDP input at the element's centre and log each step:

- `goto(path)`
- `click(loc)`
- `fill(loc, text)`: click, select all, type, then verify the value.
- `type(text)`: IME-style insert into the focused element.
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
    result.json               pass/fail, error + stack, facts, code version (HEAD + dirty files), browser version
    steps.jsonl               every goto/click/fill/press/assert, with the URL and the screenshot path
    screens/NN-<name>.png     before, action and after states
    network.jsonl             every non-GET request (server actions) and every HTTP ≥ 400 or failed load
    console.jsonl             console errors/warnings and page exceptions
    db-*.json                 side-effect rows read back from SQLite
    actor-<name>/…            the same files for the second user
  cleanup.json                what was killed, restored and removed
```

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

1. Kill the process trees of the recorded PIDs: web, collab, realtime, and any leftover browser. A PID is killed only if its OS start time still matches the recorded one (Windows `taskkill /T /F`; POSIX SIGTERM then SIGKILL). Nothing is ever killed by name.
2. Wait until the slot's ports are free. It reports any listener it cannot attribute instead of killing it.
3. Restore `tsconfig.json` / `next-env.d.ts`, but only if they differ from the snapshot solely by our dist-dir lines.
4. Delete `.verify-instances/slotN/` (DB, profiles, uploads, secret, session) and `.next-verify-slotN/`.
5. Confirm the evidence dir still exists and write `cleanup.json` into it.

It is safe to run twice. `ok:false` means read `warnings`. If `instance.json` was lost while processes still run, find their PIDs with the OS tools, using the ports in `launch.json` and the command lines that contain `.next-verify-slotN` or the slot's ports. Kill only those PIDs, then run cleanup to remove the directories.

## Helpers

All helpers live in `scripts/`. They are plain ESM with no dependencies beyond the repo's `node_modules` (better-sqlite3, bcryptjs), and they work on Windows, macOS and Linux.

| File | Role |
| --- | --- |
| `oa-verify.mjs` | CLI: `prereq [--fix]`, `launch`, `doctor`, `drive <journey> [--headed]`, `sql "<SELECT …>"`, `status`, `cleanup`; all take `--slot N` (or `OA_VERIFY_SLOT`) |
| `lib/instance.mjs` | slot layout, isolated env, state file, read-only DB |
| `lib/proc.mjs` | process listing with start fingerprints, port listeners (`netstat` / `lsof` / `ss`), owned-tree kill |
| `lib/cdp.mjs` | browser discovery (`OA_VERIFY_BROWSER` overrides), the `Page` driver, the locators |
| `journeys/*.mjs` | one runnable journey per mapped feature |
| `sync-claude-copy.mjs` | mirror this skill into `.claude/skills/verify-oa/`; `--check` compares sha256 per file |

Ad-hoc read-only queries: `node .agents/skills/verify-oa/scripts/oa-verify.mjs sql "SELECT id, title, status FROM \"ApprovalInstance\" ORDER BY createdAt DESC LIMIT 5" --slot 0` (in PowerShell, escape the inner quotes as `""ApprovalInstance""`).

## Editing this skill

The source of truth is `.agents/skills/verify-oa/` (read by Codex, Devin and Antigravity). `.claude/skills/verify-oa/` is a generated byte-for-byte copy, because Claude Code reads only `.claude/skills/`. Edit files only under `.agents`, then:

```sh
node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs          # after every change: mirror, including deletions
node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs --check  # before handing off: must print MATCH and exit 0
```

The copy is plain files on purpose. A git symlink checks out as a short text file on Windows with `core.symlinks=false`, and a stub SKILL.md that points at `.agents` depends on the model reading a second file. Devin reads both directories, so any drift between them means Devin may load the stale one.
