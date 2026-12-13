# OA feature map

This map is the repo-maintained source for verifying OA, written from a user's point of view. Each feature file has the same four sections: `Sub-features`, `How to get to it (user POV)`, `Driving it with oa-verify (CDP)` and `Gotchas`.

A feature counts as proven only for the entry points and sub-features its journey actually drives. The others are listed as **not yet driven**, and claiming them needs a new journey.

| Feature | File | Journey | One line |
| --- | --- | --- | --- |
| Login and workbench | [login-workbench.md](login-workbench.md) | `login-workbench` | Auth gate with a `next=` deep link, wrong and right password, HttpOnly session, and the `/work` dashboard. |
| Instant messaging | [im-messages.md](im-messages.md) | `im-send-message` | Send in a group chat from the Tiptap composer; another member receives it live; `Message` row and seq. |
| OA approvals | [oa-approvals.md](oa-approvals.md) | `oa-approval` | Submit a 通用审批 from 审批中心, the manager approves in the DecisionBar dialog, then instance, task and notifications are checked. |
| PMS tasks | [pms-tasks.md](pms-tasks.md) | `pms-create-task` | Create a task on a project board with priority and assignee; the assignee is notified and sees it in 我的任务. |
| Cloud docs | [docs.md](docs.md) | `docs-collab-page` | New page in a shared space; a co-viewer sees typing live through Hocuspocus; `Document.text`/`ydoc` persisted. |

Not mapped yet (all reachable from the rail or `/work`): CRM (`/crm`), ERP (`/erp`), finance (`/finance`), WMS (`/wms`), TMS (`/tms`), calendar (`/oa/calendar`), announcements (`/oa/announcements`), contacts (`/contacts`), inbox (`/inbox`), AI Studio (`/studio`), Orca (`/orca`), and settings (`/settings/*`: members, roles, departments, webhooks, AI, audit). When you add one, add a row here and give it the same four sections.
