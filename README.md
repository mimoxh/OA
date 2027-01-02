# OA 协作平台

**简体中文** | [English](README.en.md)

把消息、文档、项目、审批、客户与 AI 工作流放进同一个工作空间的一体化办公平台，数据留在自己的服务器上。

`Next.js 16` · `React 19` · `TypeScript 5` · `Prisma 7` · `SQLite` · `Tailwind CSS 4` · `Tauri 2` · `Capacitor 8`

> 私有自用 / 经授权使用，保留所有权利（All rights reserved）。见[授权说明](#授权说明)。

![工作台：待办任务、待我审批、今日日程与项目动态](docs/assets/screenshots/01-workbench.webp)

<sub>本文截图均来自本地演示实例，其中的公司、人员、客户与业务数据全部为虚构。</sub>

## 目录

- [设计理念](#设计理念)
- [功能全景](#功能全景)
- [技术架构](#技术架构)
- [快速开始](#快速开始)
- [源码自部署](#源码自部署)
- [安全与权限](#安全与权限)
- [文档索引](#文档索引)
- [授权说明](#授权说明)

## 设计理念

**通透液态玻璃（风格 B）**。出厂为纯白背景，内容落在单层阅读画布上，用 1px 细线分隔，不做卡片套卡片。状态只用低饱和圆点加文字表达，不用彩色胶囊。

- **双层背景**：管理员设置全员默认背景，每个人可以选自己的预设渐变或上传图片；个人设置优先。桌面客户端未选自定义背景时，可透出系统的 Mica（Windows）或 Vibrancy（macOS）材质。
- **导航由自己整理**：左侧入口可以拖动排序，也可以收进「更多」，只影响本人。
- **常驻与插件分层**：工作流是常驻能力；业务应用可由管理员启停；Orca 研发协同是默认关闭的插件。
- **统一动作网关**：AI 的每一次写操作都走同一个入口，按风险分级、留审计，并以当事人的权限执行。
- **隐私隔离**：个人机器人、个人模型服务与密钥只对创建者可见，超级管理员也不例外。

![个性化背景下的液态玻璃界面](docs/assets/screenshots/08-wallpaper-glass.webp)

## 功能全景

### 即时消息与 AI 助手

![群聊中的文档卡片、AI 待确认日程，以及右侧的 AI Studio](docs/assets/screenshots/02-messages-ai.webp)

| 能力 | 说明 |
| --- | --- |
| 沟通 | 单聊、群聊、话题回复、表情回应、已读回执、图片与文件、音视频通话 |
| 业务卡片 | 文档、任务、审批、客户等链接自动展开，内容按查看者的权限显示 |
| 内置 AI 助手 | 在群聊里 @ 它，或用 <kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>J</kbd> 打开 AI Studio；写操作先出确认卡 |
| 模型接入 | OpenAI 兼容接口、Anthropic、Gemini，以及通过 MCP 连接的 Hermes Agent |

### 项目管理与多维表格

![按状态分组的任务看板，卡片显示优先级、标签、进度与负责人](docs/assets/screenshots/03-project-base.webp)

| 能力 | 说明 |
| --- | --- |
| 统一任务 | 项目任务与独立任务在同一个任务中心，支持子任务、里程碑、工时与协作人 |
| 多种视图 | 表格、看板、日历、画廊与甘特图；筛选、排序、自定义列，可存为共享或个人视图 |
| 直接操作 | 拖拽调整顺序，在甘特图和日历上拖动改期，直接上传任务附件 |
| Base 多维表格 | 关联、汇总、公式、自动编号与交付物版本 |

### 云文档

![云文档：左侧目录树，右侧为需求文档正文](docs/assets/screenshots/04-docs.webp)

| 能力 | 说明 |
| --- | --- |
| 实时协同 | 基于 Yjs 的多人同时编辑，显示协作者光标，支持划词评论与历史版本 |
| 知识组织 | 个人、公开与私有空间，多级目录、收藏、双向链接图谱、模板与回收站 |
| 多种形态 | 富文本页面、多维表格与白板；支持 Word、Markdown、表格文件导入 |

### 工作流 v2

![工作流画布：左侧七个 OA 业务模块，中间为流程，右侧为选中节点的检查器](docs/assets/screenshots/05-workflow-v2.webp)

独立入口 `/workflows`。在画布上编排流程，试运行后发布：只属于本人且不碰外部系统的流程直接生效，其余先审批。正式运行只使用已发布的版本。

| 能力 | 说明 |
| --- | --- |
| OA 业务节点 | IM 沟通、云文档、日历、审批公告、项目任务、CRM 客户商机、通讯录收件箱，**7 个模块共 57 个动作** |
| AI 节点 | 两种模式：复用内置助手，或直选模型服务；可输出文本或结构化字段 |
| 代码与数据 | JS 在 QuickJS WASM 沙箱中执行；SQL 可查白名单内的 OA 数据，或连接外部 PostgreSQL、MySQL、SQLite |
| 集成 | HTTP 请求（可按状态码分支）、MCP 工具、Skills、子流程 |
| 流程控制 | 条件、循环、并行、延时等待、人工审批（可设超时） |
| 触发 | 手动、定时、任务事件、带签名的入站 Webhook |
| 治理 | L0–L3 风险分级、发布审批、版本回滚、运行记录与触发历史 |

### CRM 客户与商机

![CRM 销售概览：关键指标、销售漏斗与待跟进客户](docs/assets/screenshots/06-crm.webp)

客户、联系人、商机与跟进记录相互关联。商机看板支持拖动推进阶段，销售概览汇总漏斗、赢率与待跟进事项，并可从客户直接建群、关联项目。

### 审批、日程与公告

![OA 工作台：待我审批、常用流程、本周日程与最新公告](docs/assets/screenshots/07-approval-calendar.webp)

| 能力 | 说明 |
| --- | --- |
| 审批 | 自定义表单与多级流程，内置请假、报销、出差等模板；可在消息卡片里直接处理 |
| 日程 | 月、周视图，会议邀请与回复，忙闲查询 |
| 公告 | 分类、置顶与已读统计 |
| 通讯录与收件箱 | 组织架构、联系人备注；审批、任务与系统通知汇总在一处 |

### 可选扩展

以下模块**默认关闭**，由管理员在「设置 → 应用管理」按需启用。

| 模块 | 内容 |
| --- | --- |
| ERP | 产品、供应商、采购与销售订单 |
| 财务 | 应收应付、收付款、凭证与科目 |
| 仓储（WMS） | 仓库库位、库存、出入库与盘点 |
| 运输（TMS） | 运输单、车辆、司机与线路 |
| Orca 研发协同（插件） | 连接开发机，把任务交给专职 Bot，并同步研发会话 |

### 多端使用

![手机端：工作台、群聊与日历](docs/assets/screenshots/09-mobile.webp)

| 形态 | 说明 |
| --- | --- |
| Web / Docker | 单容器、单端口自部署 |
| 桌面端 | Tauri 客户端，可在本机创建工作空间，也可连接已有服务器；打包配置目前输出 Windows 安装包，界面代码另有 macOS 适配 |
| 手机端 | 窄屏单栏布局与底部标签栏；另有 Capacitor Android 客户端，支持后台通知 |

## 技术架构

```text
浏览器 / 桌面端 / 手机端
          │
          ▼
     单端口网关（生产）
   ┌──────┼──────────┐
   ▼      ▼          ▼
 Next.js  Hocuspocus  实时服务
 页面/API 文档协同    消息、在线状态、工作流执行器
   └──────┼──────────┘
          ▼
  Prisma + SQLite · 本地或 S3 兼容存储
```

| 层 | 技术 |
| --- | --- |
| 应用框架 | Next.js 16（App Router）、React 19、TypeScript 5 |
| 界面 | Tailwind CSS 4、Radix UI、Lucide、Recharts |
| 数据 | Prisma 7、SQLite（`better-sqlite3`） |
| 协同编辑 | Tiptap 3、Yjs、Hocuspocus 4 |
| 工作流 | `@xyflow/react` 画布、`quickjs-emscripten` 沙箱、`pg`、`mysql2` |
| AI 接入 | `@modelcontextprotocol/sdk`、多模型服务适配 |
| 实时通信 | `ws`；多实例时可选 Redis |
| 客户端 | Tauri 2（桌面）、Capacitor 8（Android） |

```text
├── src/
│   ├── app/            页面、Server Actions 与 API 路由
│   ├── components/     UI 组件与各模块界面
│   └── lib/            业务服务、权限、AI 动作网关、工作流引擎
├── server/             协同、实时与单端口网关服务
├── prisma/             数据模型与演示数据
├── desktop/            Tauri 桌面端与数据库迁移
├── mobile/             Capacitor Android 客户端
├── deploy/             生产环境 Compose 编排
├── scripts/            构建、打包与发布脚本
├── tests/              自动化测试
└── docs/               开发、部署与设计文档
```

## 快速开始

需要 Node.js 22.6 以上与 pnpm 11。Windows 上请用 PowerShell 7 运行，不要用 WSL。

```bash
cp .env.example .env     # 先准备环境变量，安装依赖时会读取 DATABASE_URL
pnpm install
pnpm db:push             # 建表
pnpm db:seed             # 写入演示数据（可选，仅用于开发）
pnpm dev
```

打开 `http://localhost:3000`。演示账号见[开发约定](docs/DEVELOPMENT.md#本地运行)；没有写入演示数据时，首次访问会进入 `/setup` 创建管理员。

常用检查：

```bash
pnpm lint
pnpm typecheck
pnpm test
```

## 源码自部署

从源码构建镜像，再用 `deploy/` 里的编排启动：

```bash
docker build -t oa-suite:local .

cd deploy
cp .env.example .env
# 编辑 .env：
#   OA_IMAGE=oa-suite:local
#   AUTH_SECRET=<足够长的随机字符串>
#   OA_PUBLIC_BASE_URL=<用户访问的地址>
docker compose up -d
```

不使用 Compose 时：

```bash
docker run -d --name oa-suite --restart unless-stopped --init \
  -p 3000:3000 \
  -e TZ=Asia/Shanghai \
  -e AUTH_SECRET="<足够长的随机字符串>" \
  -v "$PWD/oa-data/db:/data/db" \
  -v "$PWD/oa-data/attachments:/data/attachments" \
  -v "$PWD/oa-data/uploads:/data/uploads" \
  oa-suite:local
```

- **时区**：`TZ=Asia/Shanghai` 决定服务端如何解析日程与时间，按需修改。
- **持久化**：`/data/db`、`/data/attachments`、`/data/uploads` 必须挂载。数据库请放在本地磁盘，不要放在 SMB 或 NFS 网络盘上。
- **HTTP 访问**：生产环境的会话 Cookie 默认要求 HTTPS。仅在可信内网用 HTTP 时，设置 `SESSION_COOKIE_SECURE=false`。
- **根目录的 `docker-compose.yml`** 只提供开发用的可选 Redis 与 PostgreSQL，不是生产编排。

反向代理、备份、升级与迁移见 [NAS / Docker 部署指南](docs/NAS_DEPLOY.md)。

## 安全与权限

- **角色与数据范围**：细粒度权限点控制能做什么，数据范围（全部、本部门及下级、本部门、仅本人）控制能看到哪些数据。
- **动作风险分级**：

  | 级别 | 含义 | 处理方式 |
  | --- | --- | --- |
  | L0 | 只读 | 直接执行 |
  | L1 | 低风险、可撤销 | 直接执行并留回执，限时撤销 |
  | L2 | 影响他人或重要变更 | 展示差异，本人确认 |
  | L3 | 高危 | 勾选后再确认，不能设为免确认 |

- **防递归**：聊天、REST 与 MCP 入口共用同一套权限、分级与审计；工作流不能反过来调用管理工作流的动作。
- **无人值守**：自动触发的运行只能执行获准的 L1 动作，L2 与 L3 一律等待本人确认。
- **出站防护**：对外请求与数据库连接会校验目标地址以防 SSRF，云元数据地址始终拦截。
- **沙箱**：工作流的 JS 与 SQL 在独立子进程中执行，清空环境变量，并限制时间、内存与输出大小。
- **入站 Webhook**：使用 HMAC-SHA256 签名，校验时间戳并按投递编号去重，防止重放。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [开发约定](docs/DEVELOPMENT.md) | 本地运行、目录、数据修改、工作流与环境变量 |
| [NAS / Docker 部署](docs/NAS_DEPLOY.md) | 部署、反向代理、迁移、升级与备份 |
| [设计系统](docs/OA_DESIGN_SYSTEM.md) | 颜色、表面、排版、动效与组件规则 |
| [桌面端](desktop/README.md) | 能力、数据目录与构建 |
| [手机端](mobile/README.md) | Android 客户端构建与后台通知 |
| [协作者与 Agent 须知](AGENTS.md) | 在本仓库工作时必须遵守的约定 |

## 授权说明

本项目为私有自用 / 经授权使用软件，**保留所有权利（All rights reserved）**。未经授权，禁止分发或商业使用。仓库可见不代表授予任何开源许可。
