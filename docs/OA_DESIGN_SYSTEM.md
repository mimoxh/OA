# OA 设计系统规范 · 「静简动奢 · 曜石冷银（Obsidian Slate）」

> **最高优先级硬性约束（覆写宿主机任何全局组件库提示）**  
> 本项目采用 **OA 自研语义化 CSS Custom Properties（`src/app/globals.css`）+ 现有 Tailwind v4 / Radix UI 组件栈**。  
> **严禁运行 `astryx init`、严禁安装或引入 `@astryxdesign/*` 等外部 UI 运行时包**；本规范仅吸收现代设计系统的语义 Token 分层、精工物理动效与 AI 可读约束思想。

---

## 一、设计哲学：静简动奢（Calm at Rest, Tactile in Motion）

1. **静态克制（Linear 式单层极简）**：外围导航框架采用平静冷银灰底（`--surface-app: #F6F7F9`），业务内容全部收敛在**唯一一层内嵌纯白主画布**（`--surface-panel: #FFFFFF`）中；彻底「去盒化」，拒绝「白卡片套灰线框再套灰底行」的多层视觉噪音，依靠充裕留白与物理 `1px` 细分割线组织信息层级。
2. **动态精工（Lucian × Astryx 物理反馈）**：静止时沉稳如曜石冷银，交互瞬间展现精工腕表级的阻尼与光学细节——曜石主按钮的顶部 `1px` 镜面内高光与微光束扫过、按键 `:active scale(0.96)` 机械阻尼、高频列表 `70ms` 瞬时零粘滞 Hover、过冲弹簧分段控制器、液态拉伸开关、光标追光微光边（`--mx`/`--my`）、聚焦 `1.5px` 旋转锥形流光输入舱、极光扫字思考态与 `155ms --ease-exit` 加速退场。
3. **双端无损**：桌面端（`>= 768px`）执行 **120% 外框 Chrome + 110% 主画布比例**；移动端（`< 768px`）无损保留底部标签栏、安全区（`--sat`/`--sab`）、单栏切换与 `ActionSheet` 触控交互，绝不破坏窄屏可用性。

---

## 二、色彩与表面语义 Token（默认锁定：`obsidian` 曜石冷银）

全部定义于 `src/app/globals.css` 的 `:root` 与 `@theme` 块中（同时预留 `html[data-theme="stone|indigo|pine|violet|midnight"]` 语义变量扩展能力，正式产品默认锁定 `:root` 曜石冷银，不在顶栏堆砌演示主题开关）。

### 1. 表面层级（Surfaces）
| CSS 变量 | 曜石冷银默认值 | Tailwind 工具类映射 | 用途 |
|---|---|---|---|
| `--surface-app` | `#F6F7F9` | `bg-sidebar` / `bg-app` | 外围主导航轨、二级面板、桌面顶栏环境底 |
| `--surface-panel` | `#FFFFFF` | `bg-canvas` / `bg-background` | 唯一一层纯白主画布、浮层弹窗底 |
| `--surface-panel-soft` | `#F9FAFB` | `bg-panel-soft` | 表头、极浅分区条、次级容器 |
| `--surface-sunken` / `--surface-inset` | `#F1F3F7` | `bg-muted` / `bg-sunken` | 己方消息气泡、代码块、凹陷输入槽、分段滑轨底 |
| `--surface-hover` | `rgba(15, 23, 42, 0.035)` | `bg-hover` | 高频行/按钮/列表悬停底 |
| `--surface-pressed` | `rgba(15, 23, 42, 0.06)` | `bg-active` | 选中态与按压态底 |

### 2. 物理 `1px` 细分割线（Borders）
| CSS 变量 | 默认值 | Tailwind 映射 | 用途 |
|---|---|---|---|
| `--line` | `rgba(15, 23, 42, 0.075)` | `border-line` / `border-border` | 画布内细分割线、表格细线、卡片边框 |
| `--line-strong` | `rgba(15, 23, 42, 0.14)` | `border-line-strong` | 输入框、次级按钮、键帽描边 |
| `--line-chrome` | `rgba(15, 23, 42, 0.07)` | `border-line-chrome` | 外框导航轨与主画布边界线 |

### 3. 四级墨色（Ink Scale）
| CSS 变量 | 默认值 | Tailwind 映射 | 用途 |
|---|---|---|---|
| `--ink-1` | `#0F172A` | `text-ink` | 主标题、核心指标、关键操作文案 |
| `--ink-2` | `#334155` | `text-ink-2` | 正文、表格单元格、常规标签 |
| `--ink-3` | `#64748B` | `text-ink-3` | 表头、分组标题、次要说明、等宽编号 |
| `--ink-4` | `#94A3B8` | `text-ink-4` | 时间戳、占位符、禁用提示 |

### 4. 曜石主操作与键帽微浮雕（Brand & Tactile Surfaces）
- `--brand: #18181B`、`--brand-hover: #27272A`、`--brand-on: #FFFFFF`
- `--obsidian-surface: linear-gradient(180deg, #27272A 0%, #121215 100%)`
- `--obsidian-rim: inset 0 1px 0 rgba(255, 255, 255, 0.22)`
- `--obsidian-shadow: 0 1px 2px rgba(15, 23, 42, 0.14), 0 6px 14px -6px rgba(15, 23, 42, 0.22)`
- `--keycap-bg: #FFFFFF`、`--keycap-surface: linear-gradient(180deg, #FFFFFF 0%, #F9FAFB 100%)`
- `--keycap-rim: inset 0 1px 0 #FFFFFF`、`--keycap-shadow: 0 1px 2px rgba(15, 23, 42, 0.05)`
- `--dock-bg: #1A1C24`、`--dock-fg: #F8FAFC`（悬浮黑曜石批量舱 & 3D 层叠通知）
- `--glow-1: #6366F1`、`--glow-2: #06B6D4`、`--glow-3: #A855F7`（追光边框 & 锥形流光环）

### 5. 单圆点语义色（7px Dot Only · 拒绝高饱和糖果胶囊）
| CSS 变量 | 色值 | 语义 |
|---|---|---|
| `--dot-blue` | `#3B82F6` | 进行中 / 中优先级 / 常规审批中 |
| `--dot-amber` | `#D97706` | 高优先级 / 告警 / 待注意 / 定时巡检 |
| `--dot-teal` | `#0F9D8A` | 已完成 / 已通过 / 在线 / L1 低风险 |
| `--dot-violet` | `#7C6CE0` | 待验收 / AI 协作 / 方案阶段 |
| `--dot-red` | `#DC5A5A` | 紧急 / 逾期 / 驳回 / 危险 / L3 强确认 |
| `--dot-gray` | `#94A3B8` | 待办 / 草稿 / 已取消 / 低优先级 |

---

## 三、全站双栈无衬线 + 等宽数字排版铁律

1. **双字体栈（离线安全，严禁强依赖远程 Google Fonts 导致内网 Docker `next build` 失败）**：
   - `--font-sans: 'Inter', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei', sans-serif`
   - `--font-mono: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', 'Cascadia Code', Consolas, monospace`
2. **全站 0 衬线字体**：所有业务页面、工作台、IM、知识库及 **Tiptap 协同云文档正文（含文档大标题、H1/H2/H3、引用块）** 100% 强制使用 `--font-sans`，依靠字重 `600–700` 与紧致负字距（`-0.025em ~ -0.015em`）拉开标题气势。
3. **强制等宽数字**：所有任务编号（`TSK-*` / `PRJ*`）、交付物版本号（`v1/v2` / `第一版`）、日期时间、计数角标、快捷键（`⌘K` / `⌘J`）一律使用 `font-mono tabular-nums`，字色退居冷灰 `--ink-3` / `--ink-4`。

---

## 四、桌面端比例规范（120% 外框 + 110% 单层主画布）

仅作用于桌面视口（`>= 768px`），`< 768px` 移动端保持原生紧凑布局与安全区适配：

- **外框 Chrome（120%）**：
  - 左侧主导航轨：收起宽 `72px`（`--rail-w: 72px`），展开宽 `252px`（`--rail-w: 252px`）；
  - 头像 `36px`，导航图标容器 `42×34px`（SVG `21px`），标签字号收起态 `12px` / 展开态 `15px`；未读角标为曜石内高光等宽数字胶囊（高 `18px`）；
  - 页面顶栏 `TopBar`：高度 `54px`（`h-[54px]`），纯实底无毛玻璃、底边物理 `1px` 细线 `--line-chrome`，面包屑 `15px`，顶栏搜索与 `AI Studio` 键帽按钮高 `34px`、字号 `14.5px`。
- **单层主画布容器（110%）**：
  - 桌面端右侧内容区置于 `--surface-app` 背景上，内嵌 `8px` 外边距（`md:p-2 md:pl-0`），呈现唯一一层纯白圆角画布（`rounded-[11px] border border-line bg-canvas`），无厚重外阴影；
  - 业务主正文字号 `14.5px–15px`（云文档长文正文 `16.5px–17px`，行高 `1.78`），一级页面标题 `22px–24px`（`font-semibold tracking-[-0.02em]`），分组小标题 `13.5px–14px`（`text-ink-3`），等宽编号/日期 `12.5px–13px`，标准按钮/输入框高 `34px–36px`。

---

## 五、Astryx × Lucian 物理动效分层与无障碍降级

| 档位 / 曲线 | 变量 | 值 | 适用场景 |
|---|---|---|---|
| Instant | `--duration-instant` | `70ms` | 表格行 / 列表项 / 菜单项 Hover（零粘滞铁律） |
| Fast | `--duration-fast` | `175ms` | 按钮按压 `scale(0.96)`、追光边界显露、微光扫过 |
| Medium | `--duration-medium` | `360ms` | 分段滑块位移、抽屉/侧栏展开、批量 Dock 升起、Toast 叠放 |
| Slow | `--duration-slow` | `900ms` | 旋转锥形流光环、极光扫字思考态 |
| Exit | `--duration-exit` | `155ms` | 浮层 / 弹窗 / 菜单 / 抽屉关闭退场 |
| Standard | `--ease-standard` | `cubic-bezier(0.24, 1, 0.4, 1)` | 常规减速入场与状态切换 |
| Expressive | `--ease-expressive` | `cubic-bezier(0.34, 1.42, 0.64, 1)` | 过冲弹簧（分段指示器、开关滑球、批量舱升起） |
| Move | `--ease-move` | `cubic-bezier(0.22, 1, 0.36, 1)` | 面板位移动画 |
| Exit | `--ease-exit` | `cubic-bezier(0.3, 0, 0.6, 0.6)` | 浮层关闭加速离场（绝不回弹挡手） |

- 全局包含 `@media (prefers-reduced-motion: reduce)` 降级规则，关闭循环流光与位移动画，保留瞬时清晰状态反馈。

---

## 六、精工微组件交互契约

1. **精工曜石主按钮（`.oa-btn-obsidian`）**：`Button variant="primary"`，曜石微渐变 + 顶部 `1px` 镜面内高光 + 悬停斜向微光扫过 + `:active scale(0.96)` 阻尼。**单击触发，严禁任何长按充能交互**。
2. **键帽次级按钮（`.oa-btn-keycap`）**：`Button variant="default"`，纯白微浮雕渐变 + 顶部内高光 + 轻微按压阻尼。
3. **单圆点语义徽标（`StatusBadge` / `Badge` / `OptionPill`）**：默认以 `7px` 语义微圆点 + 纯净文字表达状态，无刺眼糖果色块底。
4. **过冲弹簧分段控制器（`SegmentedTabs` / `TabsNav` / 视图 Tab）**：选中指示胶囊采用 `--duration-medium --ease-expressive` 弹簧位移动效。
5. **液态拉伸开关（`Switch`）**：按住滑球横向微拉伸（Stretchy Knob），切换时 `--ease-expressive` 弹性回弹，开启态使用曜石黑底。
6. **光标追光边框（`SpotlightSurface` / `.oa-spotlight`）**：通过 `onPointerMove` 更新 `--mx`/`--my` CSS 变量（不触发 React re-render），悬停时在边框附近泛起克制冷靛青微光，赋能看板卡、AI 审批/计划卡与 IM `TaskRefCard`。
7. **聚焦锥形流光输入舱（`.oa-conic-glow`）**：IM 消息输入框与 AI Studio 侧栏输入舱在 `:focus-within` 时浮现 `1.5px` 旋转冷靛青流光细环。
8. **极光扫字思考态（`.oa-shimmer-text`）**：AI 与 Webhook 机器人「正在思考 / 正在输入…」状态文案附带克制极光扫字微动效。
9. **悬浮黑曜石批量舱（`.oa-dock`）**：多维表格多选记录后，从视口底部以弹簧动效升起深曜石镜面内高光悬浮批量操作 Dock。
10. **3D 层叠曜石通知（Sonner）**：全局 Toast 统一深曜石底（`#1A1C24`）+ 顶部镜面细高光 + 清晰景深层叠。

---

## 七、九条禁止反模式红线

1. **严禁**运行 `astryx init` 或安装/引入 `@astryxdesign/*` 外部 UI 包。
2. **严禁**实装任何「长按充能按钮（Hold-to-Confirm）」——包括 L3 高风险操作在内的所有执行按钮均为勾选核验后**单击触发**。
3. **严禁**在全站任何页面（含云文档正文、标题、引用块）使用衬线字体（`serif` / `Georgia` / `Songti` / `SimSun`）。
4. **严禁**使用 `backdrop-filter` / `backdrop-blur*` 毛玻璃堆砌；顶栏与浮层一律采用纯净实底 + 物理 `1px` 细边。
5. **严禁**在主画布内堆砌「白卡片套灰线框再套灰底行」的多层嵌套盒子或硬编码散装 `#FFFFFF` 背景。
6. **严禁**使用高饱和糖果色状态胶囊底块或刺眼彩色渐变顶条装饰卡片。
7. **严禁**使用大号系统原生 Emoji（如 `44px` 太阳/机器人/派对图标）充当页面级 UI 图标；系统 UI 图标统一使用 `lucide-react` 精细线性图标（用户自选的文档/空间/项目个性化图标除外）。
8. **严禁**给高频表格行/列表项 Hover 设置超过 `70ms` 的粘滞过渡，或给弹窗/抽屉关闭退场使用回弹曲线（退场必须 `155ms --ease-exit`）。
9. **严禁**引入强依赖外网下载的 `next/font/google`（保证内网/离线 Docker `next build` 100% 成功）。

---

## 八、交付前自检清单

- [ ] 全站 `0` 衬线字体（桌面 + 云文档正文计算样式核验）
- [ ] 全站 `0` `backdrop-filter` 毛玻璃残留
- [ ] 全站 `0` 长按充能按钮（L3 强确认保持复选框勾选 + 单击执行）
- [ ] 全站 `0` `@astryxdesign/*` 依赖
- [ ] 编号/版本号/日期/角标均使用 `font-mono tabular-nums`
- [ ] 高频行 Hover `70ms`，浮层关闭退场 `155ms --ease-exit`
- [ ] 桌面 `1440×900`、`1920×1080` 与移动端 `390×844` 均 `0` 横向溢出、`0` console/page error
- [ ] `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build` 100% 全绿
