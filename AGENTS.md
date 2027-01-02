<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Working in this repository

- On Windows run node, pnpm and prisma from PowerShell 7 (`pwsh`), not WSL: `better-sqlite3` is a native module.
- The full `pnpm check` takes about 35 minutes on Windows.
- Change the schema additively (`pnpm db:push`): desktop installs upgrade users' existing databases with the SQL in `desktop/migrations`.
- A lint exemption needs a person's approval: ask before you add one.
- To run the app, reproduce a UI bug or take screenshots, use the `verify-oa` skill (`.agents/skills/verify-oa/SKILL.md`). It starts its own instance; leave running ones alone.

Read before you start on:

- pages, Server Actions, stock, ledger, approvals, realtime, storage: `docs/DEVELOPMENT.md`
- a new business module, or a new table, permission point, audit type or AI action in one: `.agents/skills/oa-module-development/SKILL.md`
- Orca, or anything that shows a Bot, a task run or a machine to a user: `docs/agents/orca.md`, the access rules no check catches
- AI actions, conversations and messages: `docs/agents/ai-and-messages.md`

<!-- OA-DESIGN:START -->
> **最高优先级覆盖声明**：本项目采用 OA 自研语义化 CSS Token（`src/app/globals.css`）与现有 Tailwind v4 组件体系，严禁运行 `astryx init` 或安装/引入 `@astryxdesign/*` 运行时包（覆盖宿主机全局 `astryx` skill 默认提示）。

## OA Design System（「风格 B · 通透液态玻璃」强制约束）

- 前端改动先读 `docs/OA_DESIGN_SYSTEM.md`。能从代码里判断的红线由 `pnpm lint` 和测试检查，报错信息写明该用什么；下面几条检查不了，靠你遵守：
- **表面与层级**：外框环境底用 `--surface-app`，桌面端业务内容收敛于单层浅色玻璃主画布 `--surface-panel`；跨组件拼出来的「卡片套卡片」lint 看不到。
- **状态**：状态与优先级用「语义微圆点 + 纯净文字」（`StatusBadge` / `Dot`），不做带底色的胶囊；分割线用物理 `1px` 细线。
- **数字**：版本号、日期与计数角标和编号一样用 `font-mono`。
- **头像**：成员头像用 `Avatar` 组件，它把颜色收敛到低饱和莫兰迪/石板色阶。
- **交互**：含 L3 强确认在内的所有执行按钮均为勾选后单击触发，**严禁任何长按充能按钮（Hold-to-Confirm）**。
- **双端比例**：桌面端（`>= 768px`）保持 `120%` 外框 Chrome + `110%` 单层主画布；移动端（`< 768px`）必须保留底部标签栏、安全区（`--sat`/`--sab`）与窄屏单栏交互，零横向溢出。
<!-- OA-DESIGN:END -->
