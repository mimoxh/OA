// 项目成员页 Orca Bot 区块（静态源码断言）：数据属性 / 动作 / 设计红线 / 实时组件订阅
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const root = path.resolve(__dirname, "../..");
const members = readFileSync(path.join(root, "src/components/pms/members.tsx"), "utf8");
const live = readFileSync(path.join(root, "src/components/pms/project-bot-members-live.tsx"), "utf8");
const projectPage = readFileSync(path.join(root, "src/app/(app)/pms/projects/[id]/page.tsx"), "utf8");

describe("project-bot-members UI 静态断言", () => {
  it("members.tsx 渲染 Bot 区块并带全部数据属性", () => {
    assert.ok(members.includes("data-orca-project-bot-members"));
    assert.ok(members.includes("data-orca-project-bot-add"));
    assert.ok(members.includes("data-orca-project-bot-row"));
  });
  it("members.tsx 使用两个 server action 与提示文案", () => {
    assert.ok(members.includes("addProjectBotMemberAction"));
    assert.ok(members.includes("removeProjectBotMemberAction"));
    assert.ok(members.includes("仅你本人拥有或被授权的 Orca Bot 会显示在这里"));
    assert.ok(members.includes("BOT_ROLE_META"));
  });
  it("members.tsx 遵守设计红线：无 emoji 图标用法 / 无硬编码白 / 无 backdrop-blur", () => {
    assert.ok(!members.includes("backdrop-blur"));
    assert.ok(!/(#fff\b|#FFFFFF)/i.test(members));
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(members));
    assert.ok(members.includes("lucide-react"));
  });
  it("live 组件订阅两类事件并刷新", () => {
    assert.ok(live.includes("subscribeRealtime"));
    assert.ok(live.includes("ORCA_PROJECT_BOTS_EVENT"));
    assert.ok(live.includes("orca.bot.revoked"));
    assert.ok(live.includes("router.refresh()"));
  });
  it("项目页传入 botMembers/botCandidates/orcaEnabled 并挂载 live 组件", () => {
    assert.ok(projectPage.includes("botMembers={projectBotMembers}"));
    assert.ok(projectPage.includes("botCandidates={projectBotCandidates}"));
    assert.ok(projectPage.includes("orcaEnabled={orcaEnabled}"));
    assert.ok(projectPage.includes("ProjectBotMembersLive"));
    assert.ok(projectPage.includes("listProjectBotMembers"));
    assert.ok(projectPage.includes("loadProjectMemberSummaries"));
  });
});
