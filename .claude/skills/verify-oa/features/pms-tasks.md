# PMS projects and tasks

Projects (`Project`, `PRJ…`) with members, milestones, task types and a document space; tasks (`Task`) live in a project, or stand alone (独立任务, `projectId` null). The task center (`/pms/tasks`) and 我的任务 (`/pms/my-tasks`) show both kinds.

## Sub-features

- Create a project task from the project page's **新建任务** dialog: title, priority, assignee. **Driven** (`pms-create-task`).
- Assignee notification and the assignee's 我的任务 view: **driven**.
- These sub-features are **not yet driven**:
  - the project task table (the 任务 tab on desktop: a Base table locked to the project, views 全部任务 / 状态看板 / 甘特 …) and the phone layout's status-grouped list (`[data-mobile-task-list]`);
  - task detail drawer and page (`/pms/tasks/<id>`): status change, comments, attachments, rich description (`[data-testid=project-task-description-editor]`);
  - drag between columns of the 状态看板 view;
  - tabs 里程碑 / 成员 / 统计 (`?view=milestones|members|overview`; any other value, including the old `board|list|timeline|base`, opens 任务);
  - create and edit projects (新建项目 on `/pms`; 更多 → 编辑项目 / 删除项目 on the project page);
  - project group chat (更多 → 创建项目群, or 进入项目群 once it exists);
  - share to chat (更多 → 分享到会话);
  - pin to the rail (更多 → 固定到侧边栏);
  - independent tasks from the task center;
  - task from an IM message;
  - assigning to Orca bots (`Orca 专职研发团队` optgroup).

## How to get to it (user POV)

1. The rail's 工作台 tile, or the PMS module → **全部项目** (`/pms`, project cards) → click a project name → the 任务 tab (`/pms/projects/<id>`).
2. Top bar **新建任务** → the dialog → **创建任务**.
3. The assignee opens **我的任务** (`/pms/my-tasks`). The 我的任务 widget on `/work` is a different entry: its link goes to the task center `/pms/tasks`.
- **Other entry points (not yet driven):**
  - the `aria=新建任务` button (shown only in the mobile top bar);
  - **新建任务** in `/pms/tasks` and `/pms/my-tasks` (it creates an independent task unless you pick a project);
  - the IM composer's 新建任务 (`[data-composer-new-task]`).

## Driving it with oa-verify (CDP)

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive pms-create-task --slot 0
```

Steps in `scripts/journeys/pms-create-task.mjs`:

| Step | Handle | Observable |
| --- | --- | --- |
| open the project | `login("pm@demo.com")`, `goto("/pms")`, `click("text=协作平台 2.0 开发")` → `/pms/projects/<id>` | `pms-projects`, `project-board` |
| open the dialog | `click("text=新建任务")`, wait `text=创建任务` | |
| fill | `fill("label=标题", title)`, `selectOption("label=优先级", "高")`, `selectOption("label=负责人", "孙浩")` | `task-dialog-filled` |
| create | `click("text=创建任务")`, wait for the dialog to go hidden, `waitForText(title)` | `task-created`; `Task` row: `projectId`, `priority=HIGH`, `assigneeId`=dev, `reporterId`=pm; project task count +1; a `Notification` for dev containing the title → `db-after-create.json` |
| assignee | `actor("dev", "dev@demo.com")`, `goto("/pms/my-tasks")`, `waitForText(title)` | `actor-dev/screens/*-assignee-my-tasks.png` |

Other handles:

- Project cards: link text is the project name; each card's menu is `aria=项目「<name>」更多操作`.
- Desktop top bar of a project: 新建任务 and the 更多 menu, `css=button[aria-haspopup=menu][aria-label=更多操作]`, with `[role=menuitem]` items. 编辑项目 and 删除项目 only show for people who may manage the project. On a phone the same actions are in the sheet behind `aria=更多操作`.
- Task table on the project page: `[data-project-task-table=<projectId>]`. It has no 独立任务 view and no 新建 in its toolbar; new rows come from 新建记录 below the last row, new columns from 字段 → 新增. People who cannot edit the project's tasks see neither 新建记录 nor the 新建 of a board column.
- Phone task rows: `aria=任务「<title>」更多操作`.
- Assignee select: `[data-task-assignee-select]`.
- Phone task search: placeholder `搜索任务标题`.
- Every search field in the project app is the same always-visible box `[data-search-box]` (input `role=searchbox`, clear button `aria=清空搜索` when non-empty, Esc clears, Enter submits): the desktop task tables use placeholder `搜索任务`, `/pms` uses `搜索项目名称或编码` synced to `?q=`. Under `/pms` the top bar has no global-search trigger (`[data-topbar-search]`); ⌘K/Ctrl+K still opens the palette.
- Status filter above the task table and the phone list: `[data-task-status=<TODO|IN_PROGRESS|REVIEW|DONE|all>]`, with the task count in its `.font-mono`; the current one has `aria-current`.

## Gotchas

- The seed projects are 协作平台 2.0 开发 (`PRJ0001`, owner `pm`; members pm, dev, admin, ceo) and 上海星辰网络 OA 实施 (`PRJ0002`). Only project members appear in 负责人.
- Opening a project for the first time migrates its legacy document into a new project document space (a `Space` row is created on a GET). Expect that write when you diff the DB around a visit.
- The creator is stored as `Task.reporterId`; there is no `creatorId` column.
- The 任务 tab opens on 进行中 only. Add `?status=all` (or another status) to see the rest. The 状态看板 view ignores the filter.
- The last status a user clicks is remembered per project and user in `localStorage` (`oa.pms.taskStatus.<userId>.<projectId>`). A task created from the top bar or a table row starts in the current status.
- Priority and status labels come from `src/lib/labels.ts` (`HIGH` 高, `URGENT` 紧急, `TODO` 待办, …).
- `selectOption` steps through options with the arrow keys (a native `<select>` with optgroups). It verifies the final option and fails loudly if the label is absent.
