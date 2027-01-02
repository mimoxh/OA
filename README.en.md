# OA Collaboration Platform

[简体中文](README.md) | **English**

An all-in-one workplace that brings messaging, documents, projects, approvals, customers and AI workflows together, with your data on your own server.

`Next.js 16` · `React 19` · `TypeScript 5` · `Prisma 7` · `SQLite` · `Tailwind CSS 4` · `Tauri 2` · `Capacitor 8`

> Private or authorized use only. All rights reserved. See [License](#license).

![Workbench with tasks, pending approvals, today's schedule and project activity](docs/assets/screenshots/01-workbench.webp)

<sub>All screenshots come from a local demo instance. Every company, person, customer and record shown is fictional. The interface is in Chinese.</sub>

## Contents

- [Design principles](#design-principles)
- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Self-hosting from source](#self-hosting-from-source)
- [Security and permissions](#security-and-permissions)
- [Documentation](#documentation)
- [License](#license)

## Design principles

**Clear liquid glass ("Style B").** The default background is pure white. Content sits on a single reading canvas divided by 1px lines, with no cards nested inside cards. Status is a muted dot plus text, never a colored pill.

- **Two-level backgrounds**: admins set a default for everyone, and each person can pick a preset gradient or upload an image. The personal choice wins. With no custom background, the desktop client can let the system's Mica (Windows) or Vibrancy (macOS) material show through.
- **Navigation you arrange yourself**: drag sidebar entries to reorder them or tuck them under "More". This affects only you.
- **Built-ins and plugins kept apart**: workflows are always on, admins can turn business apps on or off, and Orca development collaboration is a plugin that is off by default.
- **One action gateway**: every write an AI makes goes through the same entry point, where it is graded by risk, audited and run with the permissions of the person it acts for.
- **Private by design**: personal bots, personal model services and their keys are visible only to their creator, not even to super admins.

![The liquid glass interface over a personal background](docs/assets/screenshots/08-wallpaper-glass.webp)

## Features

### Messaging and AI assistant

![A group chat with a document card and an AI event awaiting confirmation, next to AI Studio](docs/assets/screenshots/02-messages-ai.webp)

| Capability | Details |
| --- | --- |
| Conversations | Direct and group chats, threads, reactions, read receipts, images and files, voice and video calls |
| Business cards | Links to documents, tasks, approvals and customers expand in place, showing only what the viewer may see |
| Built-in AI assistant | Mention it in a group or open AI Studio with <kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>J</kbd>; write actions show a confirmation card first |
| Model services | OpenAI-compatible APIs, Anthropic, Gemini, and Hermes Agent connected over MCP |

### Projects and Base tables

![A task board grouped by status, with priority, tags, progress and assignee on each card](docs/assets/screenshots/03-project-base.webp)

| Capability | Details |
| --- | --- |
| Unified tasks | Project tasks and standalone tasks share one task center, with subtasks, milestones, time logs and collaborators |
| Multiple views | Table, board, calendar, gallery and Gantt; filter, sort, add custom columns, and save shared or personal views |
| Direct manipulation | Drag to reorder, drag on the Gantt chart or calendar to reschedule, and upload task attachments directly |
| Base tables | Relations, rollups, formulas, auto-numbering and versioned deliverables |

### Documents

![Documents with a page tree on the left and a requirements document on the right](docs/assets/screenshots/04-docs.webp)

| Capability | Details |
| --- | --- |
| Real-time editing | Yjs-based co-editing with collaborator cursors, inline comments and version history |
| Organized knowledge | Personal, public and private spaces, nested pages, favorites, a link graph, templates and a recycle bin |
| Several formats | Rich-text pages, Base tables and whiteboards; import from Word, Markdown and spreadsheets |

### Workflow v2

![The workflow canvas: seven OA modules on the left, the flow in the middle, the selected node's inspector on the right](docs/assets/screenshots/05-workflow-v2.webp)

Workflows have their own home at `/workflows`. Build a flow on the canvas, try it out, then publish it. A flow that belongs only to you and touches no outside system goes live at once; anything else needs approval first. Live runs use only published versions.

| Capability | Details |
| --- | --- |
| OA nodes | Messaging, documents, calendar, approvals and announcements, projects and tasks, CRM, directory and inbox: **7 modules, 57 actions** |
| AI nodes | Two modes: reuse a built-in assistant or call a model service directly; output text or structured fields |
| Code and data | JavaScript runs in a QuickJS WASM sandbox; SQL reads allowlisted OA data or connects to external PostgreSQL, MySQL and SQLite |
| Integrations | HTTP requests with optional status-code branches, MCP tools, Skills and subflows |
| Flow control | Conditions, loops, parallel branches, delays and human approval with optional timeouts |
| Triggers | Manual, scheduled, task events and signed inbound webhooks |
| Governance | L0–L3 risk levels, publish approval, version rollback, run records and trigger history |

### CRM

![CRM overview with key figures, the sales funnel and upcoming follow-ups](docs/assets/screenshots/06-crm.webp)

Customers, contacts, opportunities and follow-ups are linked to one another. Drag opportunities across the board to change their stage, and use the overview to track the funnel, win rate and upcoming follow-ups. You can also start a group chat from a customer or link a customer to a project.

### Approvals, calendar and announcements

![The OA workbench with pending approvals, common request types, this week's schedule and recent announcements](docs/assets/screenshots/07-approval-calendar.webp)

| Capability | Details |
| --- | --- |
| Approvals | Custom forms and multi-step flows, with templates for leave, expenses, travel and more; act on them straight from a message card |
| Calendar | Month and week views, meeting invitations and replies, free/busy lookup |
| Announcements | Categories, pinning and read counts |
| Directory and inbox | Org structure and contact notes; approvals, tasks and system notices in one place |

### Optional modules

These modules are **off by default**. An admin can turn them on under Settings → Apps.

| Module | Scope |
| --- | --- |
| ERP | Products, suppliers, purchase and sales orders |
| Finance | Receivables and payables, payments, vouchers and accounts |
| Warehouse (WMS) | Warehouses and locations, stock, inbound and outbound orders, stocktaking |
| Transport (TMS) | Transport orders, vehicles, drivers and routes |
| Orca development collaboration (plugin) | Connect development machines, hand tasks to dedicated bots and sync development sessions |

### On every device

![Mobile views of the workbench, a group chat and the calendar](docs/assets/screenshots/09-mobile.webp)

| Form | Details |
| --- | --- |
| Web / Docker | Self-hosted in one container on one port |
| Desktop | A Tauri client that can host a workspace on your own machine or connect to an existing server; packaging currently produces a Windows installer, and the client code also includes macOS adaptations |
| Mobile | A single-column layout with a bottom tab bar, plus a Capacitor Android client with background notifications |

## Architecture

```text
Browser / desktop / mobile
          │
          ▼
  Single-port gateway (production)
   ┌──────┼──────────┐
   ▼      ▼          ▼
 Next.js  Hocuspocus  Realtime service
 UI/API   co-editing  messages, presence, workflow runner
   └──────┼──────────┘
          ▼
  Prisma + SQLite · local or S3-compatible storage
```

| Layer | Technology |
| --- | --- |
| Application | Next.js 16 (App Router), React 19, TypeScript 5 |
| Interface | Tailwind CSS 4, Radix UI, Lucide, Recharts |
| Data | Prisma 7, SQLite (`better-sqlite3`) |
| Co-editing | Tiptap 3, Yjs, Hocuspocus 4 |
| Workflows | `@xyflow/react` canvas, `quickjs-emscripten` sandbox, `pg`, `mysql2` |
| AI | `@modelcontextprotocol/sdk` and adapters for several model services |
| Realtime | `ws`, with optional Redis for multiple instances |
| Clients | Tauri 2 (desktop), Capacitor 8 (Android) |

```text
├── src/
│   ├── app/            Pages, Server Actions and API routes
│   ├── components/     UI components and module screens
│   └── lib/            Business services, permissions, AI action gateway, workflow engine
├── server/             Co-editing, realtime and single-port gateway services
├── prisma/             Data model and demo data
├── desktop/            Tauri desktop client and database migrations
├── mobile/             Capacitor Android client
├── deploy/             Production Compose setup
├── scripts/            Build, packaging and release scripts
├── tests/              Automated tests
└── docs/               Development, deployment and design docs
```

## Quick start

You need Node.js 22.6 or later and pnpm 11. On Windows, use PowerShell 7 rather than WSL.

```bash
cp .env.example .env     # Do this first: installation reads DATABASE_URL
pnpm install
pnpm db:push             # Create the tables
pnpm db:seed             # Add demo data (optional, development only)
pnpm dev
```

Open `http://localhost:3000`. Demo accounts are listed in the [development guide](docs/DEVELOPMENT.md#本地运行). Without demo data, your first visit goes to `/setup`, where you create an admin.

Common checks:

```bash
pnpm lint
pnpm typecheck
pnpm test
```

## Self-hosting from source

Build the image from source, then start it with the Compose setup in `deploy/`:

```bash
docker build -t oa-suite:local .

cd deploy
cp .env.example .env
# Edit .env:
#   OA_IMAGE=oa-suite:local
#   AUTH_SECRET=<a long random string>
#   OA_PUBLIC_BASE_URL=<the address people will use>
docker compose up -d
```

Without Compose:

```bash
docker run -d --name oa-suite --restart unless-stopped --init \
  -p 3000:3000 \
  -e TZ=Asia/Shanghai \
  -e AUTH_SECRET="<a long random string>" \
  -v "$PWD/oa-data/db:/data/db" \
  -v "$PWD/oa-data/attachments:/data/attachments" \
  -v "$PWD/oa-data/uploads:/data/uploads" \
  oa-suite:local
```

- **Time zone**: `TZ=Asia/Shanghai` controls how the server interprets events and times. Change it if you need to.
- **Persistence**: `/data/db`, `/data/attachments` and `/data/uploads` must be mounted. Keep the database on a local disk, not on an SMB or NFS share.
- **Plain HTTP**: session cookies require HTTPS in production by default. Set `SESSION_COOKIE_SECURE=false` only for HTTP on a trusted private network.
- **The root `docker-compose.yml`** only provides optional Redis and PostgreSQL for development. It is not the production setup.

See the [NAS / Docker deployment guide](docs/NAS_DEPLOY.md) for reverse proxies, backups, upgrades and migration.

## Security and permissions

- **Roles and data scope**: fine-grained permissions decide what people can do. Data scope (everything, own department and below, own department, own records) decides which records they see.
- **Action risk levels**:

  | Level | Meaning | Handling |
  | --- | --- | --- |
  | L0 | Read-only | Runs immediately |
  | L1 | Low risk and reversible | Runs immediately with a receipt and a limited undo window |
  | L2 | Affects others or makes an important change | Shows the changes and waits for the person to confirm |
  | L3 | High risk | Requires a checkbox and a confirmation, and can never be exempted |

- **No recursion**: chat, REST and MCP share the same permissions, risk levels and audit trail, and a workflow cannot call the actions that manage workflows.
- **Unattended runs**: automatically triggered runs can execute only approved L1 actions. L2 and L3 always wait for the person they act for.
- **Outbound protection**: the targets of outbound requests and database connections are checked to prevent SSRF, and cloud metadata addresses are always blocked.
- **Sandboxing**: workflow JavaScript and SQL run in separate child processes with an empty environment and limits on time, memory and output size.
- **Inbound webhooks**: requests carry an HMAC-SHA256 signature, timestamps are checked, and delivery IDs are deduplicated to prevent replays.

## Documentation

These documents are in Chinese, except `AGENTS.md`, which is mostly in English.

| Document | Contents |
| --- | --- |
| [Development guide](docs/DEVELOPMENT.md) | Running locally, directory layout, data changes, workflows and environment variables |
| [NAS / Docker deployment](docs/NAS_DEPLOY.md) | Deployment, reverse proxies, migration, upgrades and backups |
| [Design system](docs/OA_DESIGN_SYSTEM.md) | Color, surfaces, typography, motion and component rules |
| [Desktop client](desktop/README.md) | Capabilities, data directory and builds |
| [Mobile client](mobile/README.md) | Building the Android client and background notifications |
| [Notes for contributors and agents](AGENTS.md) | Rules to follow when working in this repository |

## License

This is private software for personal or authorized use. **All rights reserved.** Distribution or commercial use without authorization is prohibited. Being able to view this repository does not grant an open-source license.
