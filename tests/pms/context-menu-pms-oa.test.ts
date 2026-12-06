import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeActionItems, type ActionMenuItem } from "@/components/ui/action-menu";
import {
  buildTaskAiPrompt,
  buildTaskMenuItems,
  computeQuickDueDates,
  formatTaskCode,
  type TaskMenuPatch,
  type TaskMenuTarget,
} from "@/components/pms/task-menu-model";
import {
  buildCalendarCellMenuItems,
  buildCalendarEventMenuItems,
  CALENDAR_COLOR_OPTIONS,
  computePastedEventTimes,
  type CalendarEventMenuTarget,
} from "@/app/(app)/oa/calendar/calendar-menu-model";
import { buildApprovalMenuItems, type ApprovalMenuTarget } from "@/app/(app)/oa/approvals/approval-menu-model";
import { buildOpportunityMenuItems, OPPORTUNITY_STAGES, type OpportunityMenuTarget } from "@/components/crm/opportunity-menu-model";

function keysOf(items: ActionMenuItem[]): string[] {
  return normalizeActionItems(items).map((i) => i.key);
}

function findSub(items: ActionMenuItem[], key: string) {
  const item = normalizeActionItems(items).find((i) => i.kind === "sub" && i.key === key);
  return item && item.kind === "sub" ? item : null;
}

describe("PMS 任务编号格式化与快速排期", () => {
  it("正确拼装 PRJ001-7 格式任务编号，非法参数返回 null", () => {
    assert.equal(formatTaskCode("PRJ001", 7), "PRJ001-7");
    assert.equal(formatTaskCode(" PRJ001 ", 12), "PRJ001-12");
    assert.equal(formatTaskCode("", 7), null);
    assert.equal(formatTaskCode(null, 7), null);
    assert.equal(formatTaskCode("PRJ001", 0), null);
    assert.equal(formatTaskCode("PRJ001", -1), null);
    assert.equal(formatTaskCode("PRJ001", null), null);
  });

  it("工作日与周末计算快速排期（今天/明天/本周五/下周一）", () => {
    // 2026-12-02 是周三
    const wed = computeQuickDueDates(new Date(2026, 11, 2, 10, 30));
    assert.deepEqual(wed, {
      today: "2026-12-02",
      tomorrow: "2026-12-03",
      friday: "2026-12-04",
      nextMonday: "2026-12-07",
    });

    // 2026-12-05 是周六：本周五已过，滚动到下周五避免生成过去日期
    const sat = computeQuickDueDates(new Date(2026, 11, 5, 14, 0));
    assert.deepEqual(sat, {
      today: "2026-12-05",
      tomorrow: "2026-12-06",
      friday: "2026-12-11",
      nextMonday: "2026-12-07",
    });
  });
});

describe("PMS 任务右键菜单构建（buildTaskMenuItems）", () => {
  const baseTask: TaskMenuTarget = {
    id: "t-7",
    no: 7,
    projectId: "p-1",
    projectCode: "PRJ001",
    title: "支持全局右键菜单",
    status: "IN_PROGRESS",
    priority: "HIGH",
    assigneeId: "u-2",
    dueDate: "2026-12-04",
    typeId: "ty-1",
    milestoneId: "ms-1",
    isSubtask: false,
    subtaskTotal: 2,
  };

  const members = [
    { id: "u-1", name: "管理员" },
    { id: "u-2", name: "张三" },
  ];
  const types = [
    { id: "ty-1", name: "需求", color: "green" },
    { id: "ty-2", name: "缺陷", color: "red" },
  ];
  const milestones = [
    { id: "ms-1", name: "M1 发布" },
    { id: "ms-2", name: "M2 验收" },
  ];

  const noopHandlers = () => {
    const patches: TaskMenuPatch[] = [];
    const copiedCodes: string[] = [];
    const copiedLinks: string[] = [];
    const aiPrompts: string[] = [];
    let addSubtaskCalls = 0;
    let deleteCalls = 0;
    return {
      patches,
      copiedCodes,
      copiedLinks,
      aiPrompts,
      get addSubtaskCalls() {
        return addSubtaskCalls;
      },
      get deleteCalls() {
        return deleteCalls;
      },
      handlers: {
        onOpen: () => {},
        onUpdate: (patch: TaskMenuPatch) => patches.push(patch),
        onAddSubtask: () => {
          addSubtaskCalls += 1;
        },
        onCopyCode: (code: string) => copiedCodes.push(code),
        onCopyLink: (href: string) => copiedLinks.push(href),
        onRunAi: (prompt: string) => aiPrompts.push(prompt),
        onDelete: () => {
          deleteCalls += 1;
        },
      },
    };
  };

  it("项目页编辑者（顶层任务）：展示完整二级子菜单、当前勾选态、任务编号 PRJ001-7、AI Studio 与含子任务删除提示", () => {
    const mock = noopHandlers();
    const items = buildTaskMenuItems(
      baseTask,
      {
        canEdit: true,
        meId: "u-1",
        members,
        types,
        milestones,
        aiEnabled: true,
        now: new Date(2026, 11, 2, 9, 0),
      },
      mock.handlers,
    );
    const normalized = normalizeActionItems(items);
    const keys = keysOf(items);
    assert.ok(keys.includes("open"));
    assert.ok(keys.includes("open-new-tab"));
    assert.ok(keys.includes("status"));
    assert.ok(keys.includes("priority"));
    assert.ok(keys.includes("assignee"));
    assert.ok(keys.includes("due"));
    assert.ok(keys.includes("type"));
    assert.ok(keys.includes("milestone"));
    assert.ok(keys.includes("add-subtask"));
    assert.ok(keys.includes("copy-code"));
    assert.ok(keys.includes("copy-link"));
    assert.ok(keys.includes("ai-studio"));
    assert.ok(keys.includes("delete"));

    // 当前值 checked 标记
    const statusSub = findSub(items, "status")!;
    const checkedStatus = statusSub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checkedStatus?.key, "status-IN_PROGRESS");

    const prioritySub = findSub(items, "priority")!;
    const checkedPrio = prioritySub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checkedPrio?.key, "priority-HIGH");

    const assigneeSub = findSub(items, "assignee")!;
    assert.equal(assigneeSub.children[0]?.key, "assignee-me");
    const checkedAssignee = assigneeSub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checkedAssignee?.key, "assignee-u-2");

    const dueSub = findSub(items, "due")!;
    const checkedDue = dueSub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checkedDue?.key, "due-friday");

    // 编号复制 & 删除提示
    const copyCodeItem = normalized.find((i) => i.key === "copy-code");
    assert.equal(copyCodeItem?.kind !== "separator" && copyCodeItem?.kind !== "custom" ? copyCodeItem?.label : "", "复制任务编号 (PRJ001-7)");
    if (copyCodeItem && (!copyCodeItem.kind || copyCodeItem.kind === "item")) copyCodeItem.onSelect?.();
    assert.deepEqual(mock.copiedCodes, ["PRJ001-7"]);

    const deleteItem = normalized.find((i) => i.key === "delete");
    assert.ok(deleteItem && (!deleteItem.kind || deleteItem.kind === "item") && deleteItem.danger);
    assert.match(deleteItem && (!deleteItem.kind || deleteItem.kind === "item") ? deleteItem.label : "", /含 2 个子任务/);

    // AI prompt 包含 PRJ001-7
    assert.match(buildTaskAiPrompt(baseTask), /PRJ001-7/);
  });

  it("只读成员（canEdit: false）：隐藏所有写操作和删除，保留打开/复制编号/复制链接", () => {
    const mock = noopHandlers();
    const keys = keysOf(
      buildTaskMenuItems(
        baseTask,
        {
          canEdit: false,
          meId: "u-1",
          members,
          types,
          milestones,
          aiEnabled: false,
        },
        mock.handlers,
      ),
    );
    assert.deepEqual(keys, ["open", "open-new-tab", "sep-util", "copy-code", "copy-link"]);
  });

  it("子任务（isSubtask: true）：不显示添加子任务", () => {
    const mock = noopHandlers();
    const keys = keysOf(
      buildTaskMenuItems(
        { ...baseTask, isSubtask: true, subtaskTotal: 0 },
        { canEdit: true, meId: "u-1", members, types, milestones },
        mock.handlers,
      ),
    );
    assert.equal(keys.includes("add-subtask"), false);
    assert.ok(keys.includes("status"));
    assert.ok(keys.includes("delete"));
  });

  it("我的任务页（无项目成员/类型/里程碑字典）：自动裁剪对应子菜单，保留状态/优先级/快速排期/编号/链接/删除", () => {
    const mock = noopHandlers();
    const keys = keysOf(
      buildTaskMenuItems(
        baseTask,
        { canEdit: true, meId: "u-1", aiEnabled: false },
        mock.handlers,
      ),
    );
    assert.equal(keys.includes("assignee"), false);
    assert.equal(keys.includes("type"), false);
    assert.equal(keys.includes("milestone"), false);
    assert.ok(keys.includes("status"));
    assert.ok(keys.includes("priority"));
    assert.ok(keys.includes("due"));
    assert.ok(keys.includes("copy-code"));
    assert.ok(keys.includes("copy-link"));
    assert.ok(keys.includes("delete"));
  });
});

describe("日程日历右键菜单与跨日粘贴时间偏移", () => {
  const sampleEvent: CalendarEventMenuTarget = {
    id: "ev-1",
    title: "产品周会",
    description: "评审 Q4 路线图",
    location: "3F 会议室",
    startAt: "2026-12-01T10:30:00",
    endAt: "2026-12-01T12:00:00",
    allDay: false,
    color: CALENDAR_COLOR_OPTIONS[2].hex,
    organizer: { id: "u-org", name: "组织者" },
    attendees: [
      { userId: "u-guest", status: "tentative" },
      { userId: "u-other", status: "accepted" },
    ],
    meetingGroupId: "conv-1",
  };

  const eventHandlers = {
    onOpen: () => {},
    onRespond: () => {},
    onOpenMeetingGroup: () => {},
    onStartVideoCall: () => {},
    onCopyEvent: () => {},
    onDuplicateDraft: () => {},
    onCopyLink: () => {},
    onChangeColor: () => {},
    onDelete: () => {},
  };

  it("组织者视角：可见更改颜色（8 色圆点，当前色勾选）和删除日程，不可见参会回复", () => {
    const items = buildCalendarEventMenuItems(sampleEvent, "u-org", eventHandlers);
    const keys = keysOf(items);
    assert.equal(keys.includes("rsvp"), false);
    assert.ok(keys.includes("color"));
    assert.ok(keys.includes("delete"));
    assert.ok(keys.includes("meeting-group"));
    assert.ok(keys.includes("video-call"));
    assert.ok(keys.includes("copy-event"));
    assert.ok(keys.includes("copy-link"));

    const colorSub = findSub(items, "color")!;
    assert.equal(colorSub.children.length, 8);
    const checkedColor = colorSub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checkedColor?.key, `color-${CALENDAR_COLOR_OPTIONS[2].hex}`);
  });

  it("受邀参会人视角：可见参会回复（当前状态待定已勾选），不可见更改颜色和删除日程", () => {
    const items = buildCalendarEventMenuItems(sampleEvent, "u-guest", eventHandlers);
    const keys = keysOf(items);
    assert.ok(keys.includes("rsvp"));
    assert.equal(keys.includes("color"), false);
    assert.equal(keys.includes("delete"), false);

    const rsvpSub = findSub(items, "rsvp")!;
    assert.deepEqual(
      rsvpSub.children.map((c) => c.key),
      ["rsvp-accepted", "rsvp-tentative", "rsvp-declined"],
    );
    const checkedRsvp = rsvpSub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checkedRsvp?.key, "rsvp-tentative");
  });

  it("空白格菜单：月视图含「在周视图中查看当日」，存在剪贴板草稿时出现粘贴项", () => {
    const monthWithoutClip = keysOf(
      buildCalendarCellMenuItems(
        { view: "month", day: new Date(2026, 11, 5), copiedEvent: null },
        { onNewTimed: () => {}, onNewAllDay: () => {}, onViewInWeek: () => {} },
      ),
    );
    assert.deepEqual(monthWithoutClip, ["new-timed", "new-all-day", "view-week"]);

    const weekWithClip = keysOf(
      buildCalendarCellMenuItems(
        { view: "week", day: new Date(2026, 11, 5), hour: 15, copiedEvent: sampleEvent },
        { onNewTimed: () => {}, onNewAllDay: () => {}, onPaste: () => {} },
      ),
    );
    assert.deepEqual(weekWithClip, ["new-timed", "new-all-day", "sep-paste", "paste"]);
  });

  it("跨日粘贴时间偏移：月视图保留原时分和时长，周视图按指定小时偏移，多日全天日程保留跨度", () => {
    // 月视图粘贴到 2026-12-08：保持 10:30 - 12:00
    const monthPasted = computePastedEventTimes(sampleEvent, new Date(2026, 11, 8));
    assert.equal(monthPasted.allDay, false);
    assert.equal(monthPasted.startAt, "2026-12-08T10:30");
    assert.equal(monthPasted.endAt, "2026-12-08T12:00");

    // 周视图粘贴到 2026-12-08 15:00：按原 90 分钟时长变为 15:00 - 16:30
    const weekPasted = computePastedEventTimes(sampleEvent, new Date(2026, 11, 8), 15);
    assert.equal(weekPasted.allDay, false);
    assert.equal(weekPasted.startAt, "2026-12-08T15:00");
    assert.equal(weekPasted.endAt, "2026-12-08T16:30");

    // 周视图跨午夜粘贴到 23:00：23:00 - 次日 00:30
    const crossMidnight = computePastedEventTimes(sampleEvent, new Date(2026, 11, 8), 23);
    assert.equal(crossMidnight.startAt, "2026-12-08T23:00");
    assert.equal(crossMidnight.endAt, "2026-12-09T00:30");

    // 3 天全天日程（12-01 ~ 12-03）粘贴到 12-10 -> 12-10 ~ 12-12 全天
    const allDayPasted = computePastedEventTimes(
      { startAt: "2026-12-01T00:00:00", endAt: "2026-12-03T23:59:59", allDay: true },
      new Date(2026, 11, 10),
    );
    assert.equal(allDayPasted.allDay, true);
    assert.equal(allDayPasted.startAt, "2026-12-10T00:00");
    assert.equal(allDayPasted.endAt, "2026-12-12T00:00");
  });
});

describe("审批中心右键菜单显隐（待审人 / 申请人 / 查看者）", () => {
  const baseApproval: ApprovalMenuTarget = {
    id: "ap-1",
    no: "AP20261205001",
    title: "出差报销申请",
    status: "PENDING",
    applicantId: "u-app",
    hasMyPendingTask: false,
  };
  const handlers = {
    onCopyNo: () => {},
    onCopyLink: () => {},
    onApprove: () => {},
    onReject: () => {},
    onWithdraw: () => {},
  };

  it("待审人：显示同意审批与驳回审批，不显示撤回审批", () => {
    const keys = keysOf(buildApprovalMenuItems({ ...baseApproval, hasMyPendingTask: true }, "u-approver", handlers));
    assert.ok(keys.includes("approve"));
    assert.ok(keys.includes("reject"));
    assert.equal(keys.includes("withdraw"), false);
  });

  it("申请人（审批中）：显示撤回审批，不显示同意/驳回", () => {
    const keys = keysOf(buildApprovalMenuItems(baseApproval, "u-app", handlers));
    assert.equal(keys.includes("approve"), false);
    assert.equal(keys.includes("reject"), false);
    assert.ok(keys.includes("withdraw"));
  });

  it("已结束审批单：即使是申请人也不再显示撤回或审批动作", () => {
    const keys = keysOf(
      buildApprovalMenuItems({ ...baseApproval, status: "APPROVED", hasMyPendingTask: true }, "u-app", handlers),
    );
    assert.deepEqual(keys, ["open", "open-new-tab", "sep-copy", "copy-no", "copy-link"]);
  });

  it("普通查看者：只展示查看/新标签页/复制单号/复制链接", () => {
    const keys = keysOf(buildApprovalMenuItems(baseApproval, "u-viewer", handlers));
    assert.deepEqual(keys, ["open", "open-new-tab", "sep-copy", "copy-no", "copy-link"]);
  });
});

describe("CRM 商机右键菜单权限过滤", () => {
  const opp: OpportunityMenuTarget = {
    id: "opp-1",
    name: "华东云迁移项目",
    stage: "PROPOSAL",
    customer: { id: "cus-1", name: "星辰科技" },
  };
  const handlers = {
    onStageSelect: () => {},
    onOpenBizGroup: () => {},
    onCopyLink: () => {},
  };

  it("可写用户（canWrite: true）：展示阶段推进二级子菜单，当前阶段勾选，LOST 标红", () => {
    const items = buildOpportunityMenuItems(opp, true, handlers);
    const keys = keysOf(items);
    assert.ok(keys.includes("stage"));
    assert.ok(keys.includes("customer"));
    assert.ok(keys.includes("biz-group"));
    assert.ok(keys.includes("copy-link"));

    const stageSub = findSub(items, "stage")!;
    assert.equal(stageSub.children.length, OPPORTUNITY_STAGES.length);
    const checked = stageSub.children.find((c) => c.kind !== "separator" && c.kind !== "label" && c.kind !== "sub" && c.kind !== "custom" && c.checked);
    assert.equal(checked?.key, "stage-PROPOSAL");
    const lost = stageSub.children.find((c) => c.key === "stage-LOST");
    assert.ok(lost && (!lost.kind || lost.kind === "item") && lost.danger);
  });

  it("只读用户（canWrite: false）：过滤阶段推进子菜单，保留详情/客户/商机群/复制链接", () => {
    const keys = keysOf(buildOpportunityMenuItems(opp, false, handlers));
    assert.equal(keys.includes("stage"), false);
    assert.deepEqual(keys, ["open", "open-new-tab", "sep-rel", "customer", "biz-group", "sep-copy", "copy-link"]);
  });
});

describe("normalizeActionItems 清理规则", () => {
  it("自动裁剪隐藏项、空子菜单、首尾与连续分割线", () => {
    const items: ActionMenuItem[] = [
      { kind: "separator", key: "s0" },
      { kind: "label", key: "l-empty", label: "空分组" },
      { kind: "sub", key: "empty-sub", label: "空子菜单", children: [{ key: "h1", label: "隐藏", hidden: true }] },
      { kind: "separator", key: "s1" },
      { key: "a", label: "A" },
      { kind: "separator", key: "s2" },
      { kind: "separator", key: "s3" },
      { key: "b", label: "B" },
      { kind: "separator", key: "s4" },
    ];
    assert.deepEqual(keysOf(items), ["a", "s2", "b"]);
  });
});
