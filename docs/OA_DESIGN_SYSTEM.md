# OA 设计系统 · 风格 B 通透液态玻璃

使用 src/app/globals.css 的语义变量、Tailwind v4 与 Radix UI。严禁运行 `astryx init` 或引入 `@astryxdesign/*`。规则由 eslint-rules/design.mjs 和 tests/ui/obsidian-design-system.test.ts 检查。

## 表面与内容

出厂 --surface-app 为纯白。设置 → 个人资料 → 背景与外观，选择即保存。Appearance 表以 default 保存全员默认，以用户 ID 保存个人选择。只有 settings:apps 权限可改全员默认。个人显式纯白也覆盖默认，删除后跟随最新默认。图片加载失败依次尝试全员默认和纯白。名片 profileBg* 独立。原生主窗成功应用 Mica 或 Vibrancy 且未选自定义背景时，允许外壳透出系统材质。

桌面保留 120% 外框、110% 单层阅读画布和 1px 分隔线。使用 oa-rail、oa-paper 和 oa-pop-panel，避免卡片套卡片。玻璃由全局样式集中定义，22px 模糊、1.6 饱和度、低透明细边、顶部内高光、两层软阴影。图片或渐变上阅读遮罩升至 91%。不支持模糊、减动效或减少透明度时用实底。组件内仅 src/components/contacts/profile-glass-card.tsx 可直接使用 backdrop-blur。移动端小于 768px 时单栏，保留底栏、--sat 和 --sab，不允许页面横向溢出。

## 排版与状态

Inter 与 Noto Sans SC 本地 WOFF2 按字符区间加载，正文 400、操作 500、标题 600。全局 tabular-nums，日期、版本、编号与计数加 font-mono。主文字 #262930，正文 #353941，次要 #5d6470，弱装饰 #8c93a0。重要信息使用前三档，在最暗底图上检查正文对比度至少 4.5:1。头像使用 Avatar。状态和优先级使用 StatusBadge 或 Dot 的 7px 低饱和圆点与文字，禁用彩色胶囊、紫蓝渐变和组件硬编码杂色。

## 操作与动效

主操作使用 Button primary（oa-btn-frosted），深灰字、浅白至冷灰玻璃、顶部 1px 镜面高光。普通操作用 oa-btn-keycap，选中用淡雾灰 bg-active，保留可见键盘焦点。执行只需单击，L3 勾选再单击，禁用长按充能。仅过渡明确属性，禁止 transition: all。时长使用 instant / fast / medium / slow / exit，曲线使用 --ease-standard、--ease-expressive、--ease-move、--ease-exit。新增动画必须在 prefers-reduced-motion 关闭。

## 弹窗与表单行

弹窗用 DialogContent，抽屉用 DrawerContent，都没有右上角 ×，点遮罩或按 Esc 关闭。管理、查看、配置类不放单独的「关闭」按钮。表单和确认类在 footer 放「取消」和主按钮，有未保存的改动时点遮罩和 Esc 只提示，由「取消」放弃。原生输入框自动识别，自绘控件用 data-form-value 写出当前值，搜索和筛选用 data-form-ignore 排除。手机上弹窗和抽屉必须露出可点的遮罩；真正铺满屏幕的预览和整页要有左上角「返回」。只显示一次的密钥和凭据写 unsaved="acknowledge"，点遮罩和 Esc 只提示，必须点「我已保存」。只有不能跳过的强制更新可以不给关闭方式。

输入框右侧带按钮时用 ActionField：标签在上，输入框与按钮同一行、同高、同圆角，提示在整行下方；没有标签和提示的行用 controlRowClass。

按钮分三级：primary 一个界面一个；default 和 ghost 用于次级与刷新；danger 和 danger-ghost 用于删除、撤销、停用，低饱和红字，悬停微红底。ConfirmButton 传 danger 即可。

## 页面宽度

普通 `<Page>` 使用 `max-w-page`（1120px），适用于详情、表单和收件箱。工作台、表格、看板和多栏概览使用 `<Page wide>` 与 `max-w-page-wide`（1600px）。避免为单页增加第三档最大宽度。
