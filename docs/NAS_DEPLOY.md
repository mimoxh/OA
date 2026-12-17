# 飞牛 NAS（fnOS）部署、双源发版与数据迁移指南

本指南面向飞牛 NAS（推荐参考硬件：Intel N150 / N100 + 16 GB 内存，x86_64；亦兼容 ARM64 Linux NAS），采用**单容器 + 单端口 + `NEXT_OUTPUT=standalone` + SQLite WAL + 持久化目录**架构部署 OA 协作平台。

> **部署文件位置说明**：仓库根目录的 `docker-compose.yml`（可选开发用 Redis/PostgreSQL）与 `.env.example`（本地 `pnpm dev`）保留给开发环境；生产 / NAS 单容器编排文件统一收口在 `deploy/` 目录下（无 `.nas` 后缀）：
> - `deploy/docker-compose.yml`
> - `deploy/.env.example`
> - `deploy/update-oa.sh`（NAS 端择优拉取与平滑更新脚本）

---

## 1. 架构与资源概览

容器入口（`server/standalone/main.ts`）在单个 Node 22 进程内同时托管：

- **对外单端口网关**（默认 `0.0.0.0:3000`）：
  - `/` → 转发至内部 Next.js `standalone` 服务；
  - `/collab`（WebSocket Upgrade）→ 转发至内部 Hocuspocus 文档协同服务；
  - `/rt`（WebSocket Upgrade）→ 转发至内部 Realtime 实时通信与通话信令服务；
  - `/health` → 探活接口（校验 Next / Collab / Realtime 状态），供 Docker `HEALTHCHECK`、反向代理与 `update-oa.sh` 使用。
- **内部安全边界**：Next / Collab / Realtime 仅监听 `127.0.0.1` 随机回环端口，内部管理接口（`/publish`、`/restore`、`/broadcast`）及桌面壳控制路由 `/__oa/*` 均不对外暴露。
- **自动初始化与迁移**：启动时自动创建缺失的数据目录、开启 SQLite `WAL` 模式，并在检测到新版本迁移时先用 `VACUUM INTO` 自动备份到 `backups/` 再执行迁移；空库首次访问 `/login` 会自动跳转 `/setup` 创建管理员。

| 硬件/资源维度 | 飞牛 N150 + 16G 实际建议 |
| --- | --- |
| **运行内存** | 日常 1–15 人约 `250–600 MB`；`deploy/docker-compose.yml` 默认 `mem_limit: 2g`，留足文档 ZIP 导入/导出（100–200 MB 内存压缩）余量 |
| **运行 CPU** | 空载 < 3%，日常轻载；不建议低功耗 NAS 频繁本地编译，优先在 PC 单次构建推送镜像仓库后由 NAS 拉取 |
| **持久化存储** | **强烈建议将 `db` 目录放在 SSD 存储池**（如 `/vol1`），`attachments` 与 `uploads` 可放 HDD 大容量盘（如 `/vol2`）；**严禁将 SQLite 数据库目录放在 SMB/NFS 网络共享路径** |
| **外部服务依赖** | 零外部依赖（单机无需启动 Redis / PostgreSQL） |

---

## 2. 双镜像仓库准备与镜像构建发版

推荐使用**本机单次构建 → 推双镜像仓库（内网 Forgejo + GitHub GHCR）→ NAS 择优拉取**流程：
- 开发机只需 `docker build --platform linux/amd64` 构建一次，同一份镜像打双标签分别推往内网 Forgejo（主源，内网极速）与 GitHub GHCR（备源，外网兜底）；
- 飞牛 NAS 运行 `update-oa.sh` 时自动“哪个通就用哪个”，优先拉取内网 Forgejo，不可达时自动回退 GHCR。

### 2.1 双仓库一次性登录准备（开发机 & 飞牛 NAS）

> **注意**：Forgejo Container Registry 与 GHCR 均要求镜像仓库路径**全部小写**（例如 `192.168.1.20:3000/myorg/oa-suite`、`ghcr.io/myorg/oa-suite`）。

#### 1) 内网 Forgejo Container Registry（主源）

1. **确认开启 Packages**：Forgejo 的 `app.ini` 中 `[packages] ENABLED = true`（新版 Forgejo 默认已开启）。
2. **创建 Access Token**：登录 Forgejo → 右上角头像 → **设置 → 应用 → 生成新令牌**：
   - 开发机（推镜像）：勾选 `write:package`；
   - 飞牛 NAS（只读拉取）：仅勾选 `read:package` 即可。
3. **内网 HTTP 场景配置 `insecure-registries`**（若 Forgejo 已配置受信任 HTTPS 证书可跳过本步）：
   - **Windows Docker Desktop**：打开 **Settings → Docker Engine**，在 JSON 中加入（地址替换为实际 Forgejo 主机与端口）：
     ```json
     {
       "insecure-registries": ["192.168.1.20:3000"]
     }
     ```
     点击 **Apply & Restart**。
   - **飞牛 NAS（SSH）**：编辑 `/etc/docker/daemon.json`（若文件已存在则合并 `"insecure-registries"` 字段），然后重启 Docker：
     ```bash
     sudo nano /etc/docker/daemon.json
     # 加入：
     # {
     #   "insecure-registries": ["192.168.1.20:3000"]
     # }
     sudo systemctl restart docker
     ```
4. **登录 Forgejo Registry**（开发机与飞牛 NAS 各执行一次，凭据由 Docker 托管，无需写入仓库或脚本）：
   ```bash
   docker login 192.168.1.20:3000 -u <forgejo用户名>
   # Password 处粘贴上面生成的 Access Token
   ```

#### 2) GitHub Container Registry / GHCR（备源）

1. **生成 Personal Access Token (classic)**：打开 GitHub → **Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token**：
   - 开发机（推镜像）：勾选 `write:packages`（会自动带 `read:packages`）；
   - 飞牛 NAS（只读拉取）：勾选 `read:packages`（若镜像包设为公开可免登录，私有包必须登录）。
2. **登录 GHCR**（开发机与飞牛 NAS 各执行一次）：
   ```bash
   # PowerShell（开发机）或 bash（NAS）
   docker login ghcr.io -u <github用户名>
   # Password 处粘贴上面的 PAT
   ```

### 2.2 方式 A（推荐）：本机单次构建并推送双镜像仓库

在已安装 Docker Desktop 的 Windows 开发机上（仓库根目录），通过环境变量或参数指定双仓库地址后一键构建并推送：

```powershell
# 推荐先通过环境变量配置一次（也可写入本机 gitignored 的 deploy/.env）
$env:OA_IMAGE_PRIMARY  = "192.168.1.20:3000/myorg/oa-suite"
$env:OA_IMAGE_FALLBACK = "ghcr.io/myorg/oa-suite"

# 1. 演练检查（不实际构建或推送，核对命令与标签）
.\scripts\docker\build-and-push.ps1 -Tag 0.1.7 -DryRun

# 2. 正式发版：单次构建 linux/amd64，打 0.1.7 + latest 双标签推送至 Forgejo 与 GHCR
.\scripts\docker\build-and-push.ps1 -Tag 0.1.7

# 3. 也可省略 -Tag，自动使用 <package.json version>-<git short SHA>
.\scripts\docker\build-and-push.ps1
```

跨平台 / Node CLI 等价用法：

```bash
pnpm docker:release -- --tag 0.1.7 --dry-run
pnpm docker:release -- --tag 0.1.7
```

常用容错与实用参数：

| PowerShell 参数 | Node CLI 参数 | 说明 |
| --- | --- | --- |
| `-Tag 0.1.7` | `--tag 0.1.7` | 指定版本标签；省略时自动取 `<package.json version>-<git short SHA>` |
| `-NoLatest` | `--no-latest` | 仅推送指定版本标签，不同步更新 `:latest` |
| `-SkipBuild` | `--skip-build` | 跳过 `docker build`，直接复用本机已有的 `oa-suite:<tag>` 镜像 |
| `-Only primary\|fallback` | `--only primary\|fallback` | 仅推主源（Forgejo）或备源（GHCR）；单边网络故障修复后配合 `-SkipBuild` 补推极快 |
| `-Primary <repo>` / `-Fallback <repo>` | `--primary` / `--fallback` | 临时覆盖环境变量与 `deploy/.env` 中的仓库地址 |
| `-Platform linux/arm64` | `--platform linux/arm64` | 切换目标构建架构（默认 `linux/amd64`） |
| `-DryRun` | `--dry-run` | 演练模式，打印拟执行命令和汇总表，不执行真实构建或推送 |

> 当其中一个远端未登录或网络不通时，脚本会打印明确错误与修复提示，但**继续推送另一个远端**，并在结尾输出包含完整镜像地址、Image ID 与 Digest 的汇总表。

### 2.3 方式 B（离线兜底）：本机构建并 `docker save` 导出导入

若环境完全离线或暂未配置镜像仓库，仍可沿用 `.tar` 离线导入方式：

```powershell
# 1. 构建 linux/amd64 镜像（飞牛 N150 / N100 / J4125 为 x86_64）
docker build --platform linux/amd64 -t oa-suite:latest .

# 2. 导出为 tar 包（镜像体积约 300~420 MB）
docker save -o oa-suite-amd64.tar oa-suite:latest
```

将 `oa-suite-amd64.tar` 上传到飞牛 NAS 后，任选其一导入：
- **飞牛网页端**：「Docker → 镜像 → 本地镜像 → 添加镜像 → 从文件导入」；
- **SSH 命令行**：`docker load -i /vol1/1000/docker/oa/oa-suite-amd64.tar`。

并在 `.env` 中保持 `OA_IMAGE=oa-suite:latest`。

### 2.4 方式 C（可选）：在飞牛 NAS 本地直接构建

N150 + 16 GB 内存足以完成本地构建（峰值内存约 2 GB，耗时约 3–6 分钟）。将仓库代码放到飞牛本地目录后，取消 `deploy/docker-compose.yml` 中 `build:` 三行注释并执行：

```bash
cd deploy
cp .env.example .env   # 编辑必要配置
docker compose up -d --build
```

---

## 3. 飞牛 Docker Compose 配置与目录权限

1. 在飞牛创建持久化目录（示例以 SSD 卷 `/vol1` 存库、HDD 卷 `/vol2` 存上传文件；如只有单卷均放 `/vol1` 即可）：
   ```bash
   mkdir -p /vol1/1000/docker/oa/db \
            /vol1/1000/docker/oa/attachments \
            /vol2/1000/docker/oa/uploads \
            /vol1/1000/docker/oa/mobile
   ```
2. 将仓库 `deploy/` 目录下的 3 个文件复制到飞牛编排目录（如 `/vol1/1000/docker/oa/`）：
   - `docker-compose.yml`
   - `.env.example` → 重命名为 `.env`
   - `update-oa.sh` → 执行 `chmod +x /vol1/1000/docker/oa/update-oa.sh`
3. 编辑 `/vol1/1000/docker/oa/.env`，至少修改：
   - `OA_IMAGE_PRIMARY`、`OA_IMAGE_FALLBACK`、`OA_IMAGE_TAG`（双镜像源，供 `update-oa.sh` 使用；首次直接用 `docker compose up -d` 启动时也可同步设置 `OA_IMAGE`）；
   - `OA_DB_DIR`、`OA_ATTACHMENTS_DIR`、`OA_UPLOADS_DIR`、`OA_MOBILE_DIR`：改为上面创建的真实路径；
   - `AUTH_SECRET`：用 `openssl rand -base64 48` 生成并妥善备份（**从 Windows 或旧版迁移时务必沿用原密钥**，见第 6 节）；
   - `OA_PUBLIC_BASE_URL`：改为飞牛 NAS 的局域网或域名访问地址；
   - `SESSION_COOKIE_SECURE`：按第 4 节选择 `false`（局域网 HTTP）或 `true`（HTTPS 反代）。
4. 启动容器：
   - **SSH 命令行（推荐，自动择优拉取并启动）**：
     ```bash
     cd /vol1/1000/docker/oa
     ./update-oa.sh
     # 或直接使用标准 compose 命令（无需 -f 与 --env-file）：
     docker compose up -d
     ```
   - **飞牛网页端「Docker → Compose → 新增项目」**：选择 `/vol1/1000/docker/oa` 目录与 `docker-compose.yml` 启动。
5. 验证状态：
   ```bash
   curl -s http://127.0.0.1:3000/health
   # 预期输出：{"ok":true,"services":{"next":true,"collab":true,"realtime":true}}
   ```

### 目录权限说明

- SQLite WAL 模式要求运行用户对 **`db` 整个目录**（不仅是 `oa.db` 文件本身）具有读写权限，以便创建和清理 `oa.db-wal`、`oa.db-shm` 和 `backups/`。
- 容器入口 `scripts/docker/entrypoint.sh` 默认兼容两种模式：
  - **默认（不配 `PUID`/`PGID`）**：以 root 启动，直接兼容飞牛任意挂载目录属主，开箱即用；
  - **指定非 root 属主**：在 `.env` 中设置 `PUID=1000`、`PGID=1000`（与飞牛管理员 UID/GID 对齐），容器启动时会自动 `chown` 数据目录并以 `setpriv` 降权运行。

---

## 4. 局域网 HTTP 与 HTTPS 反向代理配置

### 模式 A：纯局域网 HTTP（例如 `http://192.168.1.20:3000`）

- `.env` 中必须设置：
  ```dotenv
  SESSION_COOKIE_SECURE=false
  OA_PUBLIC_BASE_URL=http://192.168.1.20:3000
  ```
- **注意**：浏览器在非 `https://` 且非 `localhost` 地址下会限制麦克风、摄像头（音视频通话）、剪贴板写入与 PWA 桌面通知。Windows 员工可安装项目自带的桌面客户端（`oa-desktop.exe`），选择「连接已有服务器」填入 `http://192.168.1.20:3000`，桌面壳会自动为该局域网 HTTP 地址启用安全上下文。

### 模式 B：套 HTTPS 反向代理（飞牛自带反代 / Lucky / Nginx Proxy Manager）

- `.env` 中设置为：
  ```dotenv
  SESSION_COOKIE_SECURE=true
  OA_PUBLIC_BASE_URL=https://oa.example.com
  COLLAB_PUBLIC_URL=/collab
  REALTIME_PUBLIC_URL=/rt
  ```
- **反向代理必配要点**（无论使用飞牛反代、Lucky 还是 NPM）：
  1. **开启 WebSocket 支持**（`/collab` 与 `/rt` 均走同源 WebSocket Upgrade）；
  2. **透传 `X-Forwarded-Proto` 与 `X-Forwarded-Host`**（容器内置网关已保留上游转发头，使服务端自动签发 `wss://` 地址）；
  3. **最大请求体调至至少 `60m`**（匹配 `next.config.ts` 的 `proxyClientMaxBodySize: "60mb"`，否则大附件上传和 50 MB 文档 ZIP 导入会触发 `413`）；
  4. **代理读写超时建议 `>= 300s`**（避免空闲长连接被反代提前断开）。
- **手机 App** 的 release 包只信任系统 CA，必须使用公共 CA 证书（如 Let's Encrypt 自动续期），内网场景可用 DNS-01 验证，详见 `docs/mobile/deployment.md`。
- **手机 App 下载页** `/download/android`：在 `.env` 设置 `OA_MOBILE_DIR`（宿主机目录，只读挂载到容器 `/data/mobile`），用 `pnpm mobile:publish --dir <该目录>` 发布安装包，见 `docs/mobile/BUILD.md` §5。不设置时使用 `./nas-data/mobile`，目录为空时下载页显示「管理员还没有发布 Android 安装包」。

Nginx / NPM 高级配置参考片段：

```nginx
client_max_body_size 60m;

location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
}
```

---

## 5. 对接局域网 Orca Bot / 外部 Webhook 机器人

OA 与 Orca Bot 完全通过 **HTTP Webhook** 双向通信，不强依赖 NAS 宿主机安装 Orca CLI。

1. 在 `.env` 中确认：
   - `OA_PUBLIC_BASE_URL` 填写 Orca Bot 所在电脑能够访问到的飞牛地址（如 `http://192.168.1.20:3000` 或 `https://oa.example.com`），不要填 `127.0.0.1`；
   - `WEBHOOK_ALLOW_PRIVATE_NETWORK=true`（允许向局域网 IP 推送出站事件；若需更严格的白名单可改为 `false` 并配 `WEBHOOK_ALLOWED_HOSTS`）。
2. 在 OA「设置 → Webhook 机器人」中，将 Outbound URL 指向局域网内运行 Orca 的电脑地址，确保电脑防火墙放行对应端口且网络双向可达（跨网段可用 Tailscale / ZeroTier）。
3. **关于 `ORCA_CLI_PATH` / `ORCA_USER_DATA_DIR` / `ORCA_MODEL_CATALOG_PATH`**：
   - 飞牛容器内未安装 Orca 客户端时，**保持留空即可**；
   - `GET /api/im/webhooks/orca-catalog` 会在找不到 `orca` CLI 或 `agent-model-catalog.db` 时毫秒级优雅降级（无报错、无超时阻塞），界面仍支持手动输入任意基座、模型 ID 及 Effort 档位（如 `low` / `high` / `max` / `ultra`）。
4. **同步 Orca 模型目录**：在「设置 → Webhook 机器人 → Orca 模型目录」生成同步密钥，复制同步命令到运行 Orca 的电脑执行（可放进 Orca 定时自动化），聊天面板即可选择真实的基座、模型与思考强度；也可手动导入快照或添加自定义模型。详见 [orca-catalog-sync.md](orca-catalog-sync.md)。

---

## 6. Windows 本机数据迁移到飞牛 NAS

### 6.1 跨平台兼容性核查结论（代码实测）

- **文档附件（`DocumentAttachment`）**：数据库仅存 UUID `id` 与展示文件名，落盘路径固定为 `<ATTACHMENT_DIR>/<uuid>`，文档正文存站内 URL `/api/docs/attachments/<uuid>`，**完全无路径分隔符差异**。
- **IM 上传文件（`Attachment`）**：`makeStorageKey()`（`src/lib/storage/index.ts`）固定使用 `/` 生成 `im/YYYY/MM/<uuid><ext>`；`LocalStorageDriver`（`src/lib/storage/local.ts`）与 `S3StorageDriver`（`src/lib/storage/s3.ts`）均先将任何 `\` 归一化为 `/` 再解析路径，**从 Windows 直接拷到 Linux 即可无缝读取**。
- **历史库自动基线迁移**：容器启动脚本（`server/desktop/migrate.ts`）同时兼容以下两种来源的 SQLite 库：
  - `oa-desktop.exe` 桌面端数据（已有 `_oa_migrations` 表）；
  - Windows 命令行 `pnpm db:push` 数据（无 `_oa_migrations` 表时自动比对结构基线并补登，无需手动建表；有新增迁移时先自动备份再升级）。

### 6.2 来源 A：从 Windows 桌面端（`oa-desktop.exe`）迁移

1. **彻底退出桌面端**：右键 Windows 系统托盘图标，点击**「退出协作平台」**（注意：直接点右上角关闭窗口只会隐藏到托盘，服务仍在运行）。彻底退出后 Hocuspocus 会刷盘并完成 SQLite WAL checkpoint。
2. **定位数据目录**：
   - 客户端配置文件位于：`%APPDATA%\com.oa.suite.desktop\desktop.json`；
   - 默认数据目录为：`%LOCALAPPDATA%\com.oa.suite.desktop\workspace\`；
   - 若曾在桌面端「本机服务器 → 数据目录」修改过位置，以 `desktop.json` 中的 `dataDir` 字段为准。
3. **按如下映射复制到飞牛 NAS**（无需复制 `logs/`）：

   | Windows 桌面端目录内容 | 飞牛 NAS 对应目录 | 说明 |
   | --- | --- | --- |
   | `oa.db`（以及若仍存在的 `oa.db-wal`、`oa.db-shm`） | `${OA_DB_DIR}/oa.db`（含同名 `-wal`/`-shm`） | 主数据库；若存在 `-wal`/`-shm` 务必与 `oa.db` 同目录一起复制 |
   | `secret.key` | `${OA_DB_DIR}/secret.key`（或将其内容填入 `.env` 的 `AUTH_SECRET`） | **关键**：保持原密钥不变，否则已有 Webhook 机器人加密凭据无法解密 |
   | `backups/`（可选） | `${OA_DB_DIR}/backups/` | 历史自动备份 |
   | `attachments/*` | `${OA_ATTACHMENTS_DIR}/` | 文档附件（UUID 文件列表） |
   | `uploads/*` | `${OA_UPLOADS_DIR}/` | IM 聊天图片与文件（保留 `im/YYYY/MM/...` 目录结构） |

4. 若你选择了直接把 `secret.key` 复制到 `${OA_DB_DIR}/secret.key`，请将 `.env` 中的 `AUTH_SECRET` 注释掉或填入完全相同的字符串（`AUTH_SECRET` 环境变量优先级高于 `secret.key`）。
5. 启动飞牛容器并完成 6.4 验收后，在 Windows 桌面端打开「服务器与工作空间设置」，切换为**「连接已有服务器」**，填入飞牛地址（如 `http://192.168.1.20:3000` 或 `https://oa.example.com`）即可把原桌面端转为纯客户端使用。

### 6.3 来源 B：从 Windows 命令行模式（`pnpm dev` / `pnpm start`）迁移

1. 停止正在运行的 `pnpm dev` / `pnpm start` 进程。
2. 查看项目根目录 `.env`，复制以下 4 项到飞牛 NAS：
   - **数据库**：`DATABASE_URL` 指向的 SQLite 文件（默认 `prisma/dev.db`，以及若存在的 `dev.db-wal`、`dev.db-shm`）→ 重命名为 `${OA_DB_DIR}/oa.db`（对应的 `-wal`/`-shm` 需同步重命名为 `oa.db-wal`/`oa.db-shm`，或先执行一次 `sqlite3 dev.db "PRAGMA wal_checkpoint(TRUNCATE);"` 合并后再只拷单文件）；
   - **密钥**：原 `.env` 中的 `AUTH_SECRET` → 原样填入飞牛 `.env` 的 `AUTH_SECRET`；
   - **文档附件**：原 `ATTACHMENT_DIR`（默认 `storage/attachments/`）内全部文件 → `${OA_ATTACHMENTS_DIR}/`；
   - **IM 上传**：原 `STORAGE_LOCAL_DIR`（默认 `data/uploads/`）内全部目录文件 → `${OA_UPLOADS_DIR}/`。
3. 启动飞牛容器。首次启动时日志会显示已识别并基线化已有数据库，不丢失任何业务数据。

### 6.4 迁移后验收清单

- [ ] `GET /health` 返回 `{"ok":true,"services":{"next":true,"collab":true,"realtime":true}}`
- [ ] 使用原管理员账号成功登录（不跳转 `/setup`）
- [ ] 打开历史文档可正常实时编辑（WebSocket `/collab` 正常），内嵌图片/文档附件可正常预览下载
- [ ] 打开 IM 历史会话可正常收发实时消息（WebSocket `/rt` 正常），历史图片/文件可正常加载
- [ ] 若原环境配置过 Webhook 机器人，进入「设置 → Webhook 机器人」确认无「凭据解密失败」提示，并执行一次「测试连接」

---

## 7. 飞牛 NAS 择优更新、旧版平滑迁移与日常备份

### 7.1 使用 `update-oa.sh` 自动择优拉取与平滑更新

将 `deploy/update-oa.sh` 放到飞牛编排目录（与 `docker-compose.yml`、`.env` 同目录）并赋予执行权限：

```bash
cd /vol1/1000/docker/oa
chmod +x update-oa.sh
```

**日常手动更新命令：**

```bash
# 标准择优更新（优先 Forgejo，不通自动回退 GHCR；无新版本直接跳过不重启）
./update-oa.sh

# 仅演练查看候选镜像源与动作（不拉取、不改 .env、不重启）
./update-oa.sh --dry-run

# 仅拉取检测有无新镜像（不改 .env、不重启容器）
./update-oa.sh --check-only

# 升级或回退到指定版本标签
./update-oa.sh --tag 0.1.7

# 强制仅从 GHCR 备源拉取（或 --source primary 仅从 Forgejo 拉取）
./update-oa.sh --source fallback
```

**安全与自动回滚机制：**
- 重建前会自动将当前运行容器的旧镜像 ID 打上 `oa-suite:rollback` 标签（不依赖易被覆盖的 `:latest` 标签）；
- 安全原地更新 `.env` 中的 `OA_IMAGE`（保留全部注释、空行与其他环境变量及原文件权限）；
- 执行 `docker compose up -d` 后轮询本机 `http://127.0.0.1:${OA_HOST_PORT}/health`；
- 容器重启前会自动优雅刷盘协同文档，重启后若存在新迁移 SQL 会先自动备份到 `backups/` 再执行升级；
- 若新版本启动异常或健康检查超时，自动打印最近 40 行容器日志，并将 `.env` 切回 `OA_IMAGE=oa-suite:rollback` 自动回滚恢复服务。

**配置飞牛 `cron` 定时自动更新（示例：每天凌晨 4:00 检查更新）：**

```cron
0 4 * * * /vol1/1000/docker/oa/update-oa.sh >> /vol1/1000/docker/oa/update-oa.log 2>&1
```

> 脚本内置锁文件（`.update-oa.lock`，优先 `flock`、兼容 `mkdir`），无交互阻塞、日志带时间戳，即使某次拉取耗时较长也不会与下一轮定时任务重叠冲突。

### 7.2 旧版 NAS 目录平滑迁移（`.nas` → 标准 `docker-compose.yml` / `.env`）

若飞牛 NAS 上已有旧版 `docker-compose.nas.yml` 与 `.env.nas`，**无需删除容器、无需改动任何数据库或挂载卷目录**，按以下 5 步平滑切换：

```bash
cd /vol1/1000/docker/oa

# 1. 备份旧配置（保留原 .env.nas 作为备份）
cp .env.nas .env.nas.bak

# 2. 将旧 .env.nas 重命名为标准 .env（保留全部 AUTH_SECRET、路径与端口配置）
mv .env.nas .env

# 3. 追加双镜像源配置到 .env（按实际仓库地址修改）
cat <<'EOF' >> .env

# 双镜像源配置（供 update-oa.sh 择优拉取）
OA_IMAGE_PRIMARY=192.168.1.20:3000/myorg/oa-suite
OA_IMAGE_FALLBACK=ghcr.io/myorg/oa-suite
OA_IMAGE_TAG=latest
EOF

# 4. 放入新版 deploy/docker-compose.yml 与 deploy/update-oa.sh，并移走旧 docker-compose.nas.yml
mv docker-compose.nas.yml docker-compose.nas.yml.bak
chmod +x update-oa.sh

# 5. 验证配置并平滑接管现有容器（不丢失任何数据）
docker compose config >/dev/null
docker compose up -d
curl -s http://127.0.0.1:3000/health
```

> 如之前是在飞牛网页端「Docker → Compose」创建的项目，可将项目编排文件切换为新的 `docker-compose.yml`（或重新指向同一目录启动），宿主机挂载的 `db` / `attachments` / `uploads` / `mobile` 数据卷完全不变。确认运行稳定后可删除 `docker-compose.nas.yml.bak` 与 `.env.nas.bak`。

### 7.3 在线热备份数据库

- **在线热备份数据库**（无需停机，推荐加入飞牛定时任务）：
  ```bash
  docker exec oa-suite node -e '
    const Database = require("better-sqlite3");
    const db = new Database("/data/db/oa.db");
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    db.exec(`VACUUM INTO "/data/db/backups/oa-manual-${stamp}.db"`);
    db.close();
  '
  ```
- **备份范围**：定期同步 `${OA_DB_DIR}/backups/`、`${OA_ATTACHMENTS_DIR}/`、`${OA_UPLOADS_DIR}/` 与 `.env`（含 `AUTH_SECRET`）到异地/网盘。

### 7.4 可选：按路由统计访问次数（访问日志）

想知道哪些页面和接口有人在用时，可以打开访问日志。它默认关闭，关闭时服务不做任何额外的事。在 `.env` 里加上下面两行，再执行 `docker compose up -d`：

```bash
OA_ACCESS_LOG=1
OA_ACCESS_LOG_DIR=/data/db/access-log
```

- `OA_ACCESS_LOG`：`1`、`true`、`on`、`yes` 打开，其余值都是关闭。
- `OA_ACCESS_LOG_DIR`：计数文件的目录，不设时为 `<OA_DATA_DIR>/access-log`（容器里是 `/data/access-log`）。标准编排没有挂载这个默认目录，重建容器后会丢，所以上面写到已挂载的 `/data/db` 下，宿主机上对应 `${OA_DB_DIR}/access-log`。

每天一个文件 `route-counts-YYYY-MM-DD.json`，日期按容器时区（默认 UTC）。每分钟和服务停止时写一次，重启后同一天接着累计：

```json
{
  "date": "2026-12-16",
  "routes": {
    "/crm/customers/[id]": 12,
    "/work": 85
  }
}
```

- **不记录**：用户、IP、Cookie、请求头、请求方法、响应状态、查询参数、请求体和具体 id。同一页面的不同 id 合成一条。
- **不计数**：静态资源、链接预取、WebSocket 连接、`/health` 和对不上任何路由的地址。
- **怎么看数字**：这是请求次数，不是人数，也不等于打开页面的次数。页面自动刷新、在页面上保存或提交都会给该页面加一；定时轮询的接口、未登录被跳转的请求也算在内。
- 文件不会自动清理，用完可以直接删除。
