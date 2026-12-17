# Login and workbench

Email/password login with a stateless JWT cookie, redirect handling for deep links, and the personal dashboard `/work` (工作台) that summarises tasks, approvals, calendar and announcements.

## Sub-features

- `/login` form (`src/app/login/`): email + password, inline error `邮箱或密码错误`, `next=` return path (default `/messages`), demo-account hint when `admin@demo.com` exists. **Driven.**
- Auth gate (`src/proxy.ts`): an anonymous request to a protected page → `/login?next=<path>`; to a protected `/api/*` route → 401 JSON. `PUBLIC_PATHS` skip the gate: `/login`, `/setup`, `/download/android`, `/api/im/webhooks`, `/api/ai/mcp`, `/api/ai/hermes/pair`, `/api/orca/bridge`, `/api/mobile/version` (and static assets); those routes check their own tokens or need none. **Driven** for the page redirect and the 401 on `/api/realtime-token`.
- Session cookie `oa_session` (or `SESSION_COOKIE_NAME`): HttpOnly, SameSite Lax, 7 days for web, 30-day sliding for the mobile UA. **Driven** for web (attributes saved to evidence). The mobile-UA session is not yet driven.
- `/setup` first-run wizard: only reachable when the DB has zero users; creates the admin and the defaults. **Not yet driven** (see Gotchas).
- `/work` dashboard (`src/app/(app)/work/`): 今日速览 counters, 我的任务, 待我审批, 今日日程, 项目动态, app tiles, rail pinning. **Driven** to the page and its module links. The individual widgets' numbers are not yet asserted.
- Logout (`logout()` in `src/app/login/actions.ts`): the 退出登录 item in the rail's avatar menu (`src/components/shell/app-rail.tsx`), and on mobile `/me`. **Not yet driven.**
- Android download link on `/login` (`[data-android-download-link]`): **not yet driven**.

## How to get to it (user POV)

1. Open any app URL while logged out; you land on `/login` (with `?next=` if you asked for a deep page).
2. Type the email and password and press 登录; you land on `next`, or on `/messages` when there is none.
3. The left rail's 工作台 icon (`a[href="/work"]`) opens the dashboard. 工作台 in the OA module sidebar is a different page (`/oa`).

## Driving it with oa-verify (CDP)

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive login-workbench --slot 0
```

Steps in `scripts/journeys/login-workbench.mjs`:

| Step | Handle | Observable |
| --- | --- | --- |
| anonymous deep link | `goto("/oa/approvals")` | URL `/login?next=%2Foa%2Fapprovals`, text `登录协作空间` |
| wrong password | `css=input[name=email]`, `css=input[name=password]`, `css=form button[type=submit]` | text `邮箱或密码错误`; `/api/realtime-token` → 401 |
| right password | same fields, `123456` | URL back to `/oa/approvals`; exactly one HttpOnly `oa_session*` cookie; `/api/realtime-token` → 200 |
| rail → workbench | `css=a[href='/work']` | URL `/work`; inside the 「工作空间应用」 section only, the tiles `/docs`, `/oa/approvals`, `/pms`, `/crm/customers` (4 distinct modules; ERP / 财务 / WMS / TMS are off by default and the seed saves no app switches) → `workbench-links.json` |

Accounts (seed, password `123456` for all): `admin@demo.com` (张伟, admin), `ceo@demo.com` (王芳), `sales@demo.com` (李娜), `sales2@demo.com` (赵磊), `buyer@demo.com`, `wh@demo.com`, `dispatch@demo.com`, `driver@demo.com`, `pm@demo.com` (周敏), `dev@demo.com` (孙浩), `finance@demo.com`.

## Gotchas

- Login is stateless (JWT signed with `AUTH_SECRET`), so there is no session row to read back. The side effect to check is the cookie plus an authenticated API call.
- `launch` always seeds, so `/setup` redirects to `/login` and **cannot be verified with this skill as is**. Verifying it needs a launch variant that skips both seed steps; that is a precondition gap, not a passing journey.
- Seed timestamps are relative to "now", so 今日速览 counts change with the clock. Assert on structure and links, not on numbers.
- 工作台 has module links in many places (rail, 我的任务, 待我审批, documents). Count links only inside the 「工作空间应用」 section, or a page that lost its app tiles still passes. A tile goes to the module's metric page (`metrics` in `src/app/(app)/work/page.tsx`) when the user has the permission, so admin's targets differ from a member's.
- The Next.js dev-tools button (a round "N", bottom-left) overlaps the bottom of the rail in screenshots. It exists only under `next dev`.
