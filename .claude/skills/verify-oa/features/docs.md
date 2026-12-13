# Cloud docs

Spaces (`Space`) hold documents (`Document`): pages edited in Tiptap and synced through Yjs to the Hocuspocus collab server (`server/collab.ts`), which stores `Document.ydoc` and the plain `Document.text`. Uploaded files and multi-dimensional tables are other `Document` kinds in the same tree.

## Sub-features

- Create a page in a shared space (**新建** → **新建页面**): **driven** (`docs-collab-page`).
- Title save and body editing in the Tiptap editor: **driven**.
- Live co-viewing by a second user over the collab port: **driven**.
- Persistence without a save button (`Document.text`, `ydoc`), and the reload after it: **driven**.
- These sub-features are **not yet driven**:
  - file upload and import (`Document.kind = "file"`, stored under `$ATTACHMENT_DIR/docs-files/`);
  - multi-dimensional tables (database documents);
  - comments, version history (`DocumentVersion`), move between spaces;
  - personal and project spaces, space permissions and sharing;
  - the document graph view;
  - inline AI in the editor.

## How to get to it (user POV)

1. The 云文档 entry on `/work` or the rail → `/docs`, then the space name in the sidebar (公司知识库 is shown as `📚 公司知识库`) → `/docs?space=<id>`.
2. **新建** (an icon button, `aria-label` 新建) → **新建页面** → the new page opens at `/docs/<id>`.
3. Type the title, press Enter to move into the body, type the body. There is no save button.
4. A colleague opens the same `/docs/<id>` and sees the text arrive live.

## Driving it with oa-verify (CDP)

```sh
node .agents/skills/verify-oa/scripts/oa-verify.mjs drive docs-collab-page --slot 0
```

Steps in `scripts/journeys/docs-collab-page.mjs`:

| Step | Handle | Observable |
| --- | --- | --- |
| open the space | `login()`, `goto("/docs")`, `click("text=📚 公司知识库")`, wait `/docs?space=` | `space-home` |
| new page | `click("aria=新建")`, `click("text=新建页面")`, wait `/docs/<cuid>` | `Document` row in 公司知识库 with `kind=page` |
| title and body | `click("css=textarea.doc-title")`, `type(title)`, `press("Enter")`, `click("css=.ProseMirror[contenteditable=true]")`, `type(body)` | `author-typed` |
| co-viewer | `actor("ceo", "ceo@demo.com")`, `goto("/docs/<id>")`, `waitForText(body)` | `actor-ceo/…-viewer-sees-body`; collab `/health` reports `connections >= 2` |
| live append | author `press("Enter")`, `type(live)`; viewer `waitForText(live)` | `viewer-sees-live-append` |
| persistence | poll `Document.title`, `text`, `length(ydoc)` | `db-document.json`; `author-after-reload` |

## Gotchas

- The collab server writes the document on a debounce (`debounce: 1500`, `maxDebounce: 8000` in `server/collab-server.ts`), so read `Document.text` in a polling loop, not once.
- Enter in the title textarea moves focus into the body editor; it does not insert a newline in the title.
- The co-viewer needs read access to the space. `ceo@demo.com` has it for 公司知识库 in the demo seed; check access before swapping in another account.
- `connections` in collab `/health` counts every open editor on the instance, including the author's other tabs, so assert `>= 2`, not `== 2`.
