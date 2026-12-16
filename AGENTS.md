<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Working in this repository

- On Windows run node, pnpm and prisma from PowerShell 7 (`pwsh`), not WSL: `better-sqlite3` is a native module. On macOS any shell works.
- `pnpm check` is what CI runs: lint, typecheck and the full test suite, about 35 minutes on Windows.
- Resetting a database (`pnpm db:reset`, `--force-reset`) is the user's to run. Change the schema additively with `pnpm db:push`, then generate the SQL with `pnpm desktop:migration` and rename the file it creates.
- Architecture rules are lint rules (`oa/*`), and their messages name what to use instead. An exemption needs a person's approval: ask for it, and write that person's name.
- To run the app, reproduce a UI bug or take screenshots, use the `verify-oa` skill (`.agents/skills/verify-oa/SKILL.md`). It starts its own instance; leave running ones alone.

Read before you start on:

- pages, Server Actions, stock, ledger, approvals, realtime, storage: `docs/DEVELOPMENT.md`
- Orca, or anything that shows a Bot, a task run or a machine to a user: `docs/agents/orca.md`, the access rules no check catches
- AI actions, conversations and messages: `docs/agents/ai-and-messages.md`

<!-- OA-DESIGN:START -->
> **最高优先级覆盖声明**：本项目采用 OA 自研语义化 CSS Token（`src/app/globals.css`）与现有 Tailwind v4 组件体系，严禁运行 `astryx init` 或安装/引入 `@astryxdesign/*` 运行时包（覆盖宿主机全局 `astryx` skill 默认提示）。

## OA Design System（「静简动奢 · 曜石冷银」强制约束）

- 前端改动先读 `docs/OA_DESIGN_SYSTEM.md`，并严格遵守以下硬性红线：
- **表面与层级**：外框环境底用 `--surface-app`，桌面端业务内容收敛于唯一一层纯白主画布 `--surface-panel`；严禁硬编码 `#FFFFFF`，严禁叠加多层「灰线框套白卡」盒子。
- **墨色与状态**：一律用四级墨色 Token（`--ink-1` ~ `--ink-4`）与物理 `1px` 细线（`--line` / `--line-strong`）；状态与优先级一律用「`7px` 语义微圆点 + 纯净文字」，严禁高饱和糖果色状态胶囊底块与彩色渐变顶条。
- **数字**：编号（`TSK-*`）、版本号、日期、计数角标与快捷键一律 `--font-mono` + `tabular-nums`。
- **图标与头像**：页面级 UI 图标用 `lucide-react`，严禁用大号原生 Emoji 充当；成员头像用低饱和莫兰迪/石板色阶。
- **交互与动效**：含 L3 强确认在内的所有执行按钮均为勾选后单击触发，**严禁任何长按充能按钮（Hold-to-Confirm）**；高频行 Hover 严守 `70ms`（`--duration-instant`），浮层/弹窗退场严守 `155ms --ease-exit`，全局兼容 `prefers-reduced-motion: reduce`。
- **双端比例**：桌面端（`>= 768px`）保持 `120%` 外框 Chrome + `110%` 单层主画布；移动端（`< 768px`）必须保留底部标签栏、安全区（`--sat`/`--sab`）与窄屏单栏交互，零横向溢出。
<!-- OA-DESIGN:END -->
