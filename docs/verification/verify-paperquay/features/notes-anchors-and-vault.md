# Notes, anchors, and Vault settings

Notes, anchors, and Vault settings lets a user create and edit rich-text notes in the Notes workspace (preserving `paperquay://anchor/<id>` excerpt anchors when present), confirm note persistence across workspace switches and SQLite queries, and inspect Notes Vault directory authorization in Settings.

## Sub-features

- `notes-create` creates a new blank note in the `笔记` workspace and opens the Tiptap/ProseMirror editor.
- `notes-edit-save` edits the note title and body, saves the record to `paperquay-notes.sqlite`, and confirms it via `notes_list` / `notes_get`.
- `notes-reopen-persistence` switches away to another workspace and reopens the saved note from the note list to confirm rendered title and body match stored state.
- `notes-vault-settings` opens Settings → `通用`, displays `#pq-pref-notes-vault-dir`, and reads `path_authorization_status` for `notesVaultDir`.

## How to get to it (user POV)

- Click `笔记` (`button[aria-label="笔记"]`) in the primary workspace navigation rail, then click `新建笔记` (`button[aria-label="新建笔记"]`) in the notes sidebar.
- Edit the title in `input[placeholder="未命名笔记"]` and body in `.ProseMirror[contenteditable="true"]`, then click `保存` (`button[title="Ctrl / Cmd + S"]`) or press `Ctrl+S` (or wait for auto-save).
- In the reader's right-hand `摘录` (`button[title="摘录"]`) drawer, users can also create notes and insert PDF excerpt anchors (`paperquay://anchor/<id>` / `noteAnchorBlock`).
- Click `设置` (`button[aria-label="设置"]`) → `通用` to inspect or configure `笔记 Vault 目录` (`#pq-pref-notes-vault-dir`) and `选择目录` / `同步笔记 vault（兼容 Obsidian）`.

## Driving it with verify-paperquay

Preconditions:

- An isolated PaperQuay instance is running and `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` reports `ok: true`.

- **Run automated journey.** Execute `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id <id> --journey notes-vault`. The command exits `0` and writes `notes-vault-01..03.png` plus `actions.jsonl` into `.tmp-work/verify-evidence/<id>/`.
- **Create and edit note.** Click `button[aria-label="笔记"]`, then click `button[aria-label="新建笔记"]`. Wait for visible `.ProseMirror[contenteditable="true"]`. Set `input[placeholder="未命名笔记"]` to `Verify Note <runId>` via React's controlled setter, focus `.ProseMirror[contenteditable="true"]`, and insert `PaperQuay verification body for <runId>.`.
- **Save and verify SQLite side effect.** Click `button[title="Ctrl / Cmd + S"]` if visible and enabled. Poll read-only `notes_list` and `notes_get` until the created note ID, title, and body text match stored state (`notes-vault-01-saved.png`).
- **Switch workspace and reopen note.** Click `button[aria-label="文库"]`, then click `button[aria-label="笔记"]`, and click the note card button whose text matches `Verify Note <runId>`. Assert visible `input[placeholder="未命名笔记"]` value and `.ProseMirror` text both match the saved content (`notes-vault-02-reopened.png`).
- **Inspect Vault settings and authorization.** Click `button[aria-label="设置"]`, wait for `#pq-preferences-title`, ensure `通用` section is active so `#pq-pref-notes-vault-dir` is visible, and call read-only `window.paperquay.invoke('path_authorization_status')` to record `notesVaultDir` status (`notes-vault-03-vault-settings.png`). Close Settings with `Escape`.

## Gotchas

- 笔记工作区左侧栏的「未分类」文件夹树默认折叠；页面重载或切回工作区后，请先在 `input[aria-label="搜索笔记"]` 输入标题经 `[data-testid="filtered-notes-list"]` 打开目标笔记，或先点击展开「未分类」目录。

- Newly created notes store an empty string in the data layer; `未命名笔记` is only the placeholder/display fallback (`src/features/notes/notesDisplay.ts`). Always assert against the explicit title entered, not the placeholder.
- The `保存` button (`button[title="Ctrl / Cmd + S"]`) hides itself (`hidden` class) when `!dirty && !saving`. Do not assume the save button stays visible after auto-save flushes; confirm persistence via `notes_list`/`notes_get` and reopening the note.
- Binding a custom Notes Vault directory outside `dataDir` requires selecting it through the native directory picker (`select_directory`) so main-process `pathPolicy` records approval in `.paperquay-approved-roots.json`; writing a raw path without dialog authorization causes `path_authorization_status` to report `missing-approval`.
- Whenever updating notes that contain PDF excerpts, preserve every `paperquay://anchor/<id>` link and `noteAnchorBlock` node; never overwrite rich-text note bodies with lossy plain text.
