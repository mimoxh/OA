# Instant messaging (IM)

Chat between users, in direct chats, group chats and bot conversations (系统通知, 审批助手). Messages are written through server actions and fanned out by the realtime ws server (`server/realtime.ts`). The DB is the source of truth: each conversation has a monotonically increasing `seq`, and clients catch up by `seq` after a disconnect.

## Sub-features

- Open a group chat from the conversation list on `/messages`: **driven** (`im-send-message`, both users).
- Text message in a group chat via the Tiptap composer, Enter to send: **driven**.
- Live delivery to another member's open conversation (realtime `message.new`): **driven**.
- Persistence and ordering (`Message.seq` = previous max + 1; still there after reload): **driven**.
- These sub-features are **not yet driven**:
  - send button `.oa-send-btn` (instead of Enter);
  - @mention (a `@` popup in the composer);
  - emoji (`aria=表情`);
  - image and file upload (`aria=发送图片` / `aria=发送文件` open hidden `<input type=file>`s; `POST /api/im/upload`);
  - reply, and thread replies (`ThreadDrawer`);
  - reactions (`aria=表情回应`) and the message action menu (`aria=更多消息操作`);
  - edit within 24h, recall;
  - read receipts (`/api/im/conversations/[id]/receipts`);
  - in-conversation search (`SearchDrawer`) and global search (Ctrl/Cmd+K → 聊天消息);
  - quick task from the composer (`css=[data-composer-new-task]` / `aria=新建任务`);
  - share-to-chat from other modules;
  - voice and video calls (WebRTC, `CallSession`);
  - webhook bot chats and the Orca run-config bar;
  - browser desktop notifications.

## How to get to it (user POV)

- The rail's 消息 icon (`/messages`) shows the conversation list, and the last chat or an empty pane on the right. After login, `/messages` is the default landing page.
- Click a conversation row (`css=[data-conv-row]`, linking to `/messages/<conversationId>`).
- **Other entry points (not yet driven):**
  - 发起会话 (`aria=发起会话`) in the list header;
  - 通讯录 (`/contacts`) → a person → message;
  - a bot card or a notification link;
  - the global search result.

## Driving it with oa-verify (CDP)

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive im-send-message --slot 0
```

Steps in `scripts/journeys/im-send-message.mjs`:

| Step | Handle | Observable |
| --- | --- | --- |
| find the group | `sql: SELECT id FROM "Conversation" WHERE type='GROUP' AND name='全员群'` | seed precondition; the id only picks the list row |
| receiver opens it first | `actor("sales", "sales@demo.com")`, `goto("/messages")`, row `css=[data-conv-row='<id>'] a` must show 全员群, `click` it → URL `/messages/<id>`, wait `css=.im-composer` | `conversation-list`, `receiver-before` |
| sender opens it | `login()` (admin), the same list click | `conversation-list`, `db-before.json`: count, max seq |
| type + send | `click("css=.im-composer")`, `type(text)`, `press("Enter")` | `sender-typed`, then `sender-after-send` with `text~=<text>` |
| side effect | `sql: "Message" WHERE conversationId=? AND text=?` | exactly 1 row, `senderId`=admin, `type`=`TEXT`, `seq`=max+1 → `db-after.json` |
| live fan-out | receiver `waitFor("text~=<text>")` without navigation | `actor-sales/screens/*-receiver-after-live.png` |
| persistence | sender `goto` again | `sender-after-reload` |

`network.jsonl` shows the send as `POST /messages/<id>` (the server action) with status 200.

Other stable handles in the conversation view:

| Element | Handle |
| --- | --- |
| message bubble | `[data-msg-bubble=<messageId>]`, with `[data-seq]` |
| unread badge | `[data-conv-unread]` |
| bot status | `[data-conv-bot-status]` |
| composer toolbar | `[data-composer-top-bar]` |
| slash-command menu | `[data-command-menu]` |
| file bubbles | `[data-file-message]` |
| list width separator | `[data-panel-resize]` (`role=separator`, desktop only; drag ±, ArrowLeft/Right ±16 (Shift ±48), Home/End, double click restores 256; persisted in localStorage `oa.im.listWidth`) |

## Gotchas

- The composer is a ProseMirror `contenteditable` (`.im-composer`, `role=textbox`), not an `<input>`. Use `click` + `type` (CDP `insertText`) + `press("Enter")`; `fill()` value checks do not apply to it. Shift+Enter inserts a newline.
- Group members (seed): 全员群 has all 11 demo users; 销售部 has only `sales` and `sales2`; 协作平台 2.0 项目组 has `pm`, `dev` and `admin`. Pick the receiver from the group you send to.
- Display names differ from emails: `admin@demo.com` shows as 张伟, `sales@demo.com` as 李娜.
- File and image upload needs CDP `DOM.setFileInputFiles` on the hidden input; `lib/cdp.mjs` does not expose that yet (see `mobile/tools/cdp.mjs upload-files` for the call).
- The seed writes messages with times relative to launch, so list order and "昨天/今天" separators move with the clock.
