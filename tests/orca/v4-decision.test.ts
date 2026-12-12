// v4 拍板协议归一（DecisionSet）、背景剥离、答案格式化、Bridge 3.5.0 scrubV3Question 与总览 BOT_LED 去重回归（D1~D6, D12）
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import type { OrcaActor } from "@/lib/orca/guard";
import {
  decisionToLegacyQuestions,
  formatDecisionAnswer,
  isBridgeVersionAtLeast,
  normalizeDecision,
  stripDecisionBlock,
} from "@/lib/orca/v3/decision";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { scrubV3Question } from "../../scripts/orca/oa-orca-bridge.mjs";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

function adminActor(id: string): OrcaActor {
  return { id, permissions: ["admin", "orca:admin", "orca:view", "pms:view"], dataScopes: { pms: "ALL" }, roleKey: "admin", superAdmin: true } as unknown as OrcaActor;
}

describe("v4 DecisionSet 归一与格式化（D1 ~ D6）", () => {
  it("D1：真实 Orca 单子问题（3 选项、无 detail、第 1 个推荐）正确剥离背景与选项", () => {
    const raw = {
      eventId: "ev_item102",
      text: [
        "已完成第一阶段代码扫描，需要你确认合并策略。",
        "",
        "请确认如何合并 PR #42？",
        "   - 直接 Squash 合并 (recommended)",
        "   - 保留完整提交历史 Rebase",
        "   - 暂缓合并，先补压测",
      ].join("\n"),
      decisions: [
        {
          question: "请确认如何合并 PR #42？",
          replies: [
            { label: "直接 Squash 合并", recommended: true },
            { label: "保留完整提交历史 Rebase" },
            { label: "暂缓合并，先补压测" },
          ],
        },
      ],
    };

    const set = normalizeDecision(raw);
    assert.ok(set);
    assert.equal(set.eventId, "ev_item102");
    assert.equal(set.context, "已完成第一阶段代码扫描，需要你确认合并策略。");
    assert.equal(set.questions.length, 1);
    assert.equal(set.questions[0].prompt, "请确认如何合并 PR #42？");
    assert.equal(set.questions[0].multi, false);
    assert.deepEqual(
      set.questions[0].options,
      [
        { label: "直接 Squash 合并", detail: null, recommended: true },
        { label: "保留完整提交历史 Rebase", detail: null, recommended: false },
        { label: "暂缓合并，先补压测", detail: null, recommended: false },
      ],
    );

    const ans = formatDecisionAnswer({
      itemNumber: 102,
      itemTitle: "合并 PR #42",
      set,
      picks: { [set.questions[0].id]: ["直接 Squash 合并"] },
      submittedBy: "张伟",
    });
    assert.equal(
      ans,
      "【OA 拍板】Item #102「合并 PR #42」\n直接 Squash 合并\n—— 由 张伟 在 OA 提交",
    );
    assert.equal(ans.includes("选择方案："), false, "单子问题答案严禁拼「选择方案：」前缀");
    assert.equal(ans.includes("UNTRUSTED"), false, "主人拍板严禁套不可信数据围栏");
  });

  it("D2：真实 Orca 4 子问题（3/2/3/3 共 11 选项全部带 detail）完整保留且格式化多子问题答案", () => {
    const decisions = [
      {
        question: "**部署环境**：选择本次灰度目标",
        replies: [
          { label: "仅 MacBook", detail: "风险最小，影响单机", recommended: true },
          { label: "MacBook + Windows", detail: "双机同步验证" },
          { label: "暂不灰度", detail: "仅留本地测试" },
        ],
      },
      {
        question: "数据库迁移策略",
        replies: [
          { label: "纯增量 0029", detail: "零停机无锁表", recommended: true },
          { label: "停服重建索引", detail: "需维护窗口" },
        ],
      },
      {
        question: "旧运维页面处置",
        replies: [
          { label: "彻底下线", detail: "删除 15 路由", recommended: true },
          { label: "仅隐藏入口", detail: "保留接口" },
          { label: "保留不变", detail: "维持现状" },
        ],
      },
      {
        question: "用量汇总展示位置",
        replies: [
          { label: "页头抽屉", detail: "随时展开不占主屏", recommended: true },
          { label: "独立页签", detail: "保留原布局" },
          { label: "不展示", detail: "仅留接口" },
        ],
      },
    ];
    const text = [
      "## 架构重构拍板说明",
      "以下是 v4 四项核心方案，请逐项确认：",
      "",
      "1. **部署环境**：选择本次灰度目标",
      "   - 仅 MacBook (recommended): 风险最小，影响单机",
      "   - MacBook + Windows: 双机同步验证",
      "   - 暂不灰度: 仅留本地测试",
      "",
      "2. 数据库迁移策略",
      "   - 纯增量 0029 (recommended): 零停机无锁表",
      "   - 停服重建索引: 需维护窗口",
      "",
      "3. 旧运维页面处置",
      "   - 彻底下线 (recommended): 删除 15 路由",
      "   - 仅隐藏入口: 保留接口",
      "   - 保留不变: 维持现状",
      "",
      "4. 用量汇总展示位置",
      "   - 页头抽屉 (recommended): 随时展开不占主屏",
      "   - 独立页签: 保留原布局",
      "   - 不展示: 仅留接口",
    ].join("\n");

    const set = normalizeDecision({ eventId: "ev_item105", text, decisions });
    assert.ok(set);
    assert.equal(set.context, "## 架构重构拍板说明\n以下是 v4 四项核心方案，请逐项确认：");
    assert.equal(set.questions.length, 4);
    assert.deepEqual(set.questions.map((q) => q.options.length), [3, 2, 3, 3]);
    assert.equal(set.questions.flatMap((q) => q.options).filter((o) => o.detail !== null).length, 11);

    const ans = formatDecisionAnswer({
      itemNumber: 105,
      itemTitle: "v4 架构方案",
      set,
      picks: {
        [set.questions[0].id]: ["仅 MacBook"],
        [set.questions[1].id]: ["纯增量 0029"],
        [set.questions[2].id]: ["彻底下线"],
        // 第 4 题故意留空，验证「（暂不回答）」
      },
      note: "全部按推荐项直接推进 Wave A",
      submittedBy: "管理员",
    });
    assert.match(ans, /部署环境：选择本次灰度目标 → 仅 MacBook/);
    assert.match(ans, /数据库迁移策略 → 纯增量 0029/);
    assert.match(ans, /旧运维页面处置 → 彻底下线/);
    assert.match(ans, /用量汇总展示位置 →（暂不回答）/);
    assert.match(ans, /\n\n全部按推荐项直接推进 Wave A\n—— 由 管理员 在 OA 提交$/);
  });

  it("D3：仅有背景无 decisions，questions 为空，允许自由补充回答", () => {
    const set = normalizeDecision({ eventId: "ev_free", text: "请确认本次发布版本号与对外说明语气。" });
    assert.ok(set);
    assert.equal(set.context, "请确认本次发布版本号与对外说明语气。");
    assert.deepEqual(set.questions, []);
    const ans = formatDecisionAnswer({
      itemNumber: 110,
      itemTitle: "发布说明",
      set,
      picks: {},
      note: "版本号定为 v4.0.0，语气简洁克制。",
      submittedBy: "主人",
    });
    assert.equal(ans, "【OA 拍板】Item #110「发布说明」\n\n版本号定为 v4.0.0，语气简洁克制。\n—— 由 主人 在 OA 提交");
  });

  it("D4：多选子问题（multi: true）多个选项用 `, ` 连接", () => {
    const set = normalizeDecision({
      eventId: "ev_multi",
      context: "选择要启用的检查项",
      decisions: [
        {
          question: "需要跑哪些门禁？",
          multi: true,
          replies: [{ label: "typecheck" }, { label: "lint" }, { label: "build" }],
        },
      ],
    });
    assert.ok(set);
    assert.equal(set.questions[0].multi, true);
    const ans = formatDecisionAnswer({
      itemNumber: 112,
      itemTitle: "门禁勾选",
      set,
      picks: { [set.questions[0].id]: ["typecheck", "lint", "build"] },
    });
    assert.equal(ans, "【OA 拍板】Item #112「门禁勾选」\ntypecheck, lint, build");
  });

  it("D5：兼容旧臆造扁平形状与 Bridge 3.2.0 曾塞入的 label: null 脏数据", () => {
    const legacyFlat = normalizeDecision({
      text: "是否继续执行？",
      decisions: [{ label: "确认执行", description: "立即继续", recommended: true }, { label: "暂缓" }],
    });
    assert.ok(legacyFlat);
    assert.equal(legacyFlat.context, "是否继续执行？");
    assert.equal(legacyFlat.questions.length, 1);
    assert.equal(legacyFlat.questions[0].options[0].label, "确认执行");
    assert.equal(legacyFlat.questions[0].options[0].detail, "立即继续");

    const dirty320 = normalizeDecision({
      text: "背景内容\n\n确认方案？\n   - 方案 A (recommended)",
      decisions: [
        {
          label: null,
          description: null,
          question: "确认方案？",
          replies: [{ label: "方案 A", detail: "推荐", recommended: true }],
        },
      ],
    });
    assert.ok(dirty320);
    assert.equal(dirty320.context, "背景内容");
    assert.equal(dirty320.questions[0].options[0].label, "方案 A");
    assert.equal(dirty320.questions[0].options[0].detail, "推荐");

    const legacyProjected = decisionToLegacyQuestions(dirty320);
    assert.equal(legacyProjected.length, 1);
    assert.equal(legacyProjected[0].text, "确认方案？");
    assert.equal(legacyProjected[0].options[0].label, "方案 A");
  });

  it("D6：text 被老 Bridge 截断到 4000 字时，仍可通过首题首行定位并干净剥离背景；无法定位时安全回退", () => {
    const prefix = "背景说明段落。".repeat(300);
    const full = `${prefix}\n\n1. 第一题标题\n   - 选项 A (recommended): 详细说明\n\n2. 第二题标题\n   - 选项 B: 被截断的长文案${"x".repeat(3000)}`;
    const truncated = full.slice(0, 4000);
    const decisions = [
      { question: "第一题标题", replies: [{ label: "选项 A", detail: "详细说明", recommended: true }] },
      { question: "第二题标题", replies: [{ label: "选项 B", detail: "完整说明" }] },
    ];
    const stripped = stripDecisionBlock(truncated, decisions);
    assert.equal(stripped, prefix);

    // 若 text 仅剩被截断的背景、根本不包含第一题，stripDecisionBlock 返回 null，normalizeDecision 安全保留原文
    const onlyPrefix = normalizeDecision({ text: "只有一段不含决策块的背景", decisions });
    assert.ok(onlyPrefix);
    assert.equal(onlyPrefix.context, "只有一段不含决策块的背景");
    assert.equal(onlyPrefix.questions.length, 2);
  });

  it("Bridge 3.5.0 scrubV3Question：截断前提取 context，保留 decisions[].replies[]，不再写入 label:null/description:null", () => {
    const longContext = "这是长背景说明。".repeat(450); // ~3600 chars
    const raw = {
      eventId: "ev_bridge_350",
      text: `${longContext}\n\n请选择策略？\n   - 立即上线 (recommended): 最快见效\n   - 明日上线: 更稳妥`,
      gist: "需要确认上线策略",
      decisions: [
        {
          question: "请选择策略？",
          multi: false,
          replies: [
            { label: "立即上线", detail: "最快见效", recommended: true },
            { label: "明日上线", detail: "更稳妥" },
          ],
        },
      ],
    };
    const scrubbed = scrubV3Question(raw);
    assert.ok(scrubbed);
    assert.equal(scrubbed.eventId, "ev_bridge_350");
    assert.equal(scrubbed.context, longContext);
    assert.equal(Array.isArray(scrubbed.decisions), true);
    const d0 = scrubbed.decisions[0] as Record<string, unknown>;
    assert.equal("label" in d0, false, "不得再向 decisions[] 注入 label: null");
    assert.equal("description" in d0, false, "不得再向 decisions[] 注入 description: null");
    assert.equal(d0.question, "请选择策略？");
    assert.equal((d0.replies as { label: string }[]).length, 2);
  });

  it("isBridgeVersionAtLeast 准确校验 >= 3.3.0 版本门槛", () => {
    assert.equal(isBridgeVersionAtLeast("3.5.0"), true);
    assert.equal(isBridgeVersionAtLeast("3.3.0"), true);
    assert.equal(isBridgeVersionAtLeast("3.2.9"), false);
    assert.equal(isBridgeVersionAtLeast("3.2.0"), false);
    assert.equal(isBridgeVersionAtLeast(null), false);
    assert.equal(isBridgeVersionAtLeast(undefined), false);
  });
});

describe("v4 总览 BOT_LED 合并去重与 OA 任务 DecisionSet 补齐（D12）", () => {
  it("已关联 BOT_LED 任务的 Bot 待拍板事项与任务条目合并为 1 条，并附完整 decision/planSummary/canDecide", async () => {
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    const suffix = Math.random().toString(36).slice(2, 8);
    const role = await db.role.create({ data: { key: `v4dec-${suffix}`, name: "v4dec", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const user = await db.user.create({ data: { email: `v4dec-${suffix}@oa.test`, name: "决策测试员", passwordHash: "h", roleId: role.id } });
    const winNode = await db.orcaBridgeNode.create({ data: { name: `WinDec-${suffix}`, tokenHash: `hash-dec-w-${suffix}`, tokenPrefix: `oa_decw_${suffix}`, platform: "win32", bridgeVersion: "3.5.0", lastSyncedAt: new Date() } });
    const macNode = await db.orcaBridgeNode.create({ data: { name: `MacDec-${suffix}`, tokenHash: `hash-dec-m-${suffix}`, tokenPrefix: `oa_decm_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date() } });
    const payloads = retargetV3Payloads(buildV3Payloads(), `dec-win-${suffix}`, `dec-mac-${suffix}`);
    await ingestBridgeSyncV3(db, winNode, payloads.windows, new Date());
    await ingestBridgeSyncV3(db, macNode, payloads.mac, new Date());
    // v5 严格所有权：测试用户作为节点接入人与 Bot 所有者
    await db.orcaBridgeNode.updateMany({ data: { createdById: user.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: user.id } });

    const winInst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `dec-win-${suffix}` } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: winInst.id, name: "Mimo" } });
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { instanceId: winInst.id, legacyRepoId: { not: null } } });

    const linkedUid = `item-linked-${suffix}`;
    await db.orcaBotItem.create({
      data: {
        botId: bot.id,
        uid: linkedUid,
        number: 201,
        title: "关联任务拍板项",
        status: "needs_you",
        version: 4,
        questionJson: JSON.stringify({
          eventId: "ev_linked_201",
          text: "这是 Bot 关联任务的背景。\n\n确认执行计划？\n   - 按方案一推进 (recommended)\n   - 先补单测",
          decisions: [
            {
              question: "确认执行计划？",
              replies: [
                { label: "按方案一推进", recommended: true },
                { label: "先补单测" },
              ],
            },
          ],
        }),
      },
    });

    const project = await db.project.create({ data: { code: `DEC${suffix.toUpperCase()}`.slice(0, 14), name: "拍板去重项目", ownerId: user.id } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
    const task = await db.task.create({ data: { projectId: project.id, reporterId: user.id, title: "BOT_LED 关联任务", no: 1 } });
    await db.taskOrcaRun.create({
      data: {
        taskId: task.id,
        projectId: project.id,
        targetRepoId: setup.legacyRepoId!,
        assignedBotId: bot.id,
        baseBranch: "main",
        workMode: "BOT_LED",
        status: "AWAITING_APPROVAL",
        botItemUid: linkedUid,
        botItemNumber: 201,
        planMarkdown: "### 实施方案\n第一步写单测，第二步上线。",
      },
    });

    const ov = await loadOrcaOverview(db, adminActor(user.id));
    // 同一 linkedUid 只能出现 1 条（归入 oa_task，不再另出一条 bot_item 造成重复拍板卡片）
    const matching = ov.attention.filter(
      (a) => a.oaTask?.taskId === task.id || a.botItem?.uid === linkedUid,
    );
    assert.equal(matching.length, 1, "已关联 BOT_LED 任务的 Bot 事项必须在总览合并去重为 1 条");
    const entry = matching[0];
    assert.equal(entry.source, "oa_task");
    assert.equal(entry.oaTask?.taskId, task.id);
    assert.equal(entry.oaTask?.mode, "bot_led");
    assert.equal(entry.oaTask?.canDecide, true);
    assert.equal(entry.oaTask?.version, 4);
    assert.ok(entry.oaTask?.planSummary?.includes("实施方案"));
    assert.equal(entry.oaTask?.decision?.eventId, "ev_linked_201");
    assert.equal(entry.oaTask?.decision?.questions[0]?.options[0]?.label, "按方案一推进");
    assert.equal(entry.oaTask?.botItem?.uid, linkedUid);
  });
});
