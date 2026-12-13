# OA approvals (审批中心)

Configurable approval flows: a form schema plus approver steps (`ApprovalFlow`). An instance (`ApprovalInstance`, number `SP…`) moves through `ApprovalTask`s; each decision notifies people and refreshes the 审批助手 bot cards in IM. Business flows (purchase orders, expense → voucher) hook in through `src/lib/services/approval-hooks.ts`.

## Sub-features

- Start an approval: flow picker `/oa/approvals/new` → form `/oa/approvals/new?flow=<key>` → 提交审批. **Driven** with `general` (通用审批).
- Approver resolution: the `manager` step resolves to the applicant's department manager (`dev@demo.com` → `pm@demo.com`). **Driven** (task row + approver notification).
- Approve via the DecisionBar (`[data-decision-bar]`) → 同意 → dialog comment → 确认同意. **Driven** (instance `APPROVED`, `finishedAt`, task comment, applicant notification, the applicant sees 已通过).
- These sub-features are **not yet driven**:
  - reject (驳回; a comment is required: 确认驳回 stays disabled while it is empty);
  - withdraw (撤回 by the applicant);
  - comments on the detail page;
  - re-submit from an old instance (`?from=<id>`);
  - AI draft prefill (`?aiDraft=`);
  - multi-step flows (`expense`: manager then the finance role; `trip`: manager then the manager role);
  - expense → automatic voucher;
  - `purchase_order` (a system flow, only reachable from ERP);
  - flow management `/oa/flows` (the `oa:flow` permission);
  - list tabs other than 待我审批 (`?tab=done|mine|all`).

## How to get to it (user POV)

- Applicant: rail 工作台 or the OA module → 审批中心 (`/oa/approvals`) → **发起审批** → a flow card (e.g. 通用审批) → fill → **提交审批**. You land on `/oa/approvals/<id>`.
- Approver: 审批中心 opens on the **待我审批** tab (`?tab=todo`, the default) → click the title → detail → **同意** / **驳回**.
- **Other entry points (not yet driven):**
  - the 审批助手 bot card in 消息;
  - the 待我审批 widget on `/work`;
  - notification links in 收件箱 (`/inbox`);
  - the mobile list (`[data-mobile-approval-list]`, below the `md` breakpoint).

## Driving it with oa-verify (CDP)

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive oa-approval --slot 0
```

Steps in `scripts/journeys/oa-approval.mjs`:

| Step | Handle | Observable |
| --- | --- | --- |
| applicant opens the list | `login("dev@demo.com")`, `goto("/oa/approvals")` | `applicant-approvals` |
| start | `click("text=发起审批")` → `/oa/approvals/new`, then `click("text=通用审批")` → `?flow=general` | |
| fill | `fill("label=审批标题", title)`, `fill("label=审批内容", content)` | `applicant-form-filled` |
| submit | `click("text=提交审批")` → URL `/oa/approvals/<cuid>` | `applicant-submitted`; `ApprovalInstance` row PENDING with `formData.content`; `ApprovalTask` PENDING for pm; a `Notification` for pm linking to the instance → `db-after-submit.json` |
| approver | `actor("pm", "pm@demo.com")`, `goto("/oa/approvals")`, `click("text=<title>")`, wait `css=[data-decision-bar]` | `approver-list`, `approver-detail` |
| decide | record dev's existing `Notification` ids, then `click("text=同意")`, `fill("css=[role=dialog] textarea", comment)`, `click("text=确认同意")`, wait for the decision bar to go hidden | `approver-dialog`, `approver-after`; instance `APPROVED` + `finishedAt`, task `APPROVED` with the comment; exactly one **new** `Notification` for dev with `link=/oa/approvals/<id>`, `type=approval`, `actorId`=pm and title `你的「<title>」已审批通过` → `db-after-approve.json` |
| applicant sees the result | `goto("/oa/approvals/<id>")`, text `已通过` and the comment | `applicant-sees-approved` |

Other handles: list rows are `[data-approval-row=<id>]`, and each row's menu is `aria=审批「<title>」更多操作`. Dynamic form fields have no `name`; use `label=<field label>` (from `formSchema` in `src/lib/setup/defaults.ts`). Labels for status values come from `src/lib/labels.ts` (`PENDING` 审批中, `APPROVED` 已通过, …).

## Gotchas

- Most seed users are **their own department manager**: `admin`, `ceo`, `sales`, `pm`, `wh`, `buyer` and `finance` manage the department they sit in. For them a `manager` step resolves to themselves. Use `dev@demo.com` (→ `pm`), `sales2@demo.com` (→ `sales`), or `dispatch@demo.com`/`driver@demo.com` (→ `wh`) as the applicant when you need two different people.
- `date` and `select` fields (请假, 出差, 费用报销) go through the browser's native controls. Use `selectOption` for `<select>`. Typing into `type=date` is locale-dependent (the browser is launched with `--lang=zh-CN`) and has **not** been verified by a journey yet.
- The `user` field type (知会人) is a custom MemberSelect popover, not a native select. It is not yet driven.
- The dialog's textarea is the only textarea inside `[role=dialog]`; scope to the dialog, because the detail page also has a comment box.
- Several notifications share the instance link (the approver's 待你审批, the applicant's result). "Some notification links to the instance" proves nothing; compare against the ids recorded before the decision and match type, actor and title (`finalize()` in `src/lib/services/approval.ts`).
