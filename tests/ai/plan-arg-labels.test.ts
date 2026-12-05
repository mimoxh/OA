// 计划卡（ActionPlanCardView）中依赖前序步骤产出的未决步骤：参数名的中文友好标签与枚举值中文化
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import type { Card } from "@/lib/im/types";
import { AI_ACTION_DEFS, AI_PLAN_ACTION } from "@/lib/ai/actions/catalog";
import { actionParameters } from "@/lib/ai/actions/registry";
import { PLAN_ARG_LABELS, planArgLabel, planArgValue } from "@/lib/ai/actions/plan-shared";
import { setupGateway, type Fixture } from "./gateway-fixture";

const HAN = /[一-龥]/;
let f: Fixture;

before(async () => {
  f = await setupGateway([{ key: "alice", perms: ["pms:view", "crm:view", "crm:write", "oa:view", "ai:use"], scopes: { pms: "SELF", crm: "SELF" } }]);
});

after(() => f.close());

describe("计划卡参数中文标签", () => {
  it("常见英文参数名都有中文标签", () => {
    const keys = ["description", "startAt", "endAt", "title", "content", "priority", "dueDate", "stage", "customerId", "projectId", "documentId", "taskId", "eventId", "opportunityId", "assignee", "location", "attendees"];
    for (const k of keys) assert.match(planArgLabel(k) ?? "", HAN, k);
    assert.deepEqual([planArgLabel("startAt"), planArgLabel("endAt"), planArgLabel("dueDate"), planArgLabel("customerId")], ["开始时间", "结束时间", "截止日期", "客户"]);
  });

  it("全部写动作的顶层参数都有中文标签（新增动作参数时必须补齐映射）", () => {
    for (const d of AI_ACTION_DEFS) {
      if (d.access !== "write" || d.name === AI_PLAN_ACTION) continue;
      for (const k of Object.keys(actionParameters(d.name).properties ?? {})) assert.match(planArgLabel(k, d.name) ?? "", HAN, `${d.name}.${k}`);
    }
    assert.ok(Object.values(PLAN_ARG_LABELS).every((v) => HAN.test(v)));
    assert.equal(planArgLabel("not_a_param"), undefined, "未知参数名交给调用方回退");
  });

  it("同名参数按动作区分含义：parentId / status / type / content", () => {
    assert.equal(planArgLabel("parentId", "pms_create_task"), "父任务");
    assert.equal(planArgLabel("parentId", "docs_create_page"), "上级页面");
    assert.equal(planArgLabel("status", "calendar_respond_event"), "回复");
    assert.equal(planArgLabel("status", "pms_update_task"), "任务状态");
    assert.equal(planArgLabel("type", "crm_create_followup"), "跟进方式");
    assert.equal(planArgLabel("content", "pms_add_task_comment"), "评论内容");
  });

  it("枚举值中文化（优先级 / 阶段 / 审批决定 / 修订方式 / 回复 / 布尔），占位引用与自由文本原样保留", () => {
    assert.equal(planArgValue("priority", "HIGH"), "高");
    assert.equal(planArgValue("stage", "NEGOTIATION"), "商务谈判");
    assert.equal(planArgValue("decision", "reject"), "驳回");
    assert.equal(planArgValue("mode", "append", "docs_patch_content"), "文末追加");
    assert.equal(planArgValue("status", "declined", "calendar_respond_event"), "拒绝");
    assert.equal(planArgValue("status", "DONE", "pms_update_task"), "已完成");
    assert.equal(planArgValue("type", "visit", "crm_create_followup"), "拜访");
    assert.equal(planArgValue("allDay", "true"), "是");
    assert.equal(planArgValue("priority", "{{$step.0.id}}"), "{{$step.0.id}}");
    assert.equal(planArgValue("title", "HIGH"), "HIGH", "非枚举参数不替换");
  });

  it("计划卡上依赖前序产出的未决步骤：参数摘要显示中文标签与「‹第 N 步·字段›」，不再出现英文参数名", async () => {
    const r = await f.call(await f.ctx("alice"), "propose_action_plan", {
      title: "建任务后约会",
      steps: [
        { action: "pms_create_task", args: { title: "准备评审材料", priority: "HIGH" } },
        { action: "calendar_create_event", args: { title: "评审会", startAt: "2030-01-02 15:00", endAt: "2030-01-02 16:00", description: "材料：{{$step.0.href}}", location: "3 号会议室" } },
        { action: "pms_create_task", args: { title: "会后跟进", dueDate: "2030-01-03", priority: "URGENT", description: "承接 {{$step.0.title}}" } },
      ],
    });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    const plan = await db.aiActionPlan.findUniqueOrThrow({ where: { id: r.result.planId } });
    const card = JSON.parse((await db.message.findUniqueOrThrow({ where: { id: plan.messageId! } })).content) as Card;
    const ev = card.plan!.steps[1];
    assert.ok(ev.args?.length, "依赖前序产出的步骤展示参数摘要");
    const labels = ev.args!.map((a) => a.label);
    for (const l of labels) assert.match(l, HAN, `标签 ${l}`);
    assert.ok(labels.includes("开始时间") && labels.includes("结束时间") && labels.includes("日程说明") && labels.includes("地点"), labels.join(","));
    assert.equal(ev.args!.find((a) => a.label === "日程说明")!.value, "材料：‹第 1 步·href›");
    const follow = card.plan!.steps[2];
    assert.equal(follow.args!.find((a) => a.label === "优先级")!.value, "紧急");
    assert.equal(follow.args!.find((a) => a.label === "截止日期")!.value, "2030-01-03");
    assert.ok(!card.plan!.steps.some((s) => s.args?.some((a) => /^[A-Za-z]+$/.test(a.label))), "没有英文参数名");
  });
});
