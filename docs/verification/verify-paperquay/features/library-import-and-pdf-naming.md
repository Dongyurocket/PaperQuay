# Library import and PDF filename normalization

Library import and PDF filename normalization lets a user import PDFs into PaperQuay's managed library, preview rule-based filename changes in a confirmation dialog, apply selected renames on disk and in SQLite, and roll back the latest batch with one click.

## Sub-features

- `library-import-copy` imports a PDF into the managed storage directory and renders a paper row in the library list.
- `naming-preview` opens the normalization preview dialog and lists current vs. proposed filenames, filter tabs, and selection counts.
- `naming-apply` renames selected managed PDFs on disk, updates attachment paths in the library store, and displays a completion status banner.
- `naming-rollback` reverts the latest completed normalization batch after confirmation and restores the previous filename on disk.

## How to get to it (user POV)

- Click `导入 PDF` (`button[title="导入 PDF"]`) in the library toolbar or empty-state call to action, or drag and drop PDF files onto the library list.
- Select a paper row (`[data-paper-row-id]`) in the `文库` workspace, click `更多文献操作` (`button[aria-label="更多文献操作"]`) in the details pane, and choose `规范化 PDF 文件名…` (`[role="menuitem"]`).
- Select multiple papers in the library and trigger batch normalization from the batch action bar.
- Open `设置` (`button[aria-label="设置"]`), choose `文库与 Zotero`, and open whole-library or translated-only PDF filename normalization.

## Driving it with verify-paperquay

Preconditions:

- An isolated PaperQuay instance is running and `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` reports `ok: true`.
- Runtime fixture `audit-simple.pdf` exists under `<userDataDir>/PaperQuay/verify-fixtures/`.

- **Run automated journey.** Execute `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id <id> --journey library-naming`. The command exits `0` and writes `library-naming-01..04.png` plus `actions.jsonl` into `.tmp-work/verify-evidence/<id>/`.
- **Import and trigger renameable diff.** Switch to `button[aria-label="文库"]`; seed `audit-simple.pdf` via `library_import_pdfs` (`importMode: "copy"`) because headless CDP cannot operate native `showOpenDialog`, then update the paper's metadata via `library_update_paper` (`title`, `year`, `authors`) so the managed PDF filename differs from the active naming template. Selecting `[data-paper-row-id="<paperId>"]` reveals `button[aria-label="更多文献操作"]` (`library-naming-01-selected.png`).
- **Open normalization preview.** Click `button[aria-label="更多文献操作"]`, then click `[role="menu"] [role="menuitem"]` containing `规范化 PDF 文件名`. The dialog `#pdf-filename-normalize-title` (`规范化 PDF 文件名`) opens, finishes loading (`正在生成文件名预览` disappears), and shows `可改名 1` with `执行规范化 (` enabled (`library-naming-02-preview.png`).
- **Apply normalization and verify disk side effect.** Click the primary dialog button containing `执行规范化 (`. A `[role="status"]` banner appears containing `整理结果 · 规范化完成` (`已改名 1 项`). A read-only `library_get_paper` lookup and host `fs.access` check confirm `storedPath` changed, the renamed PDF exists on disk, and the old path no longer exists (`library-naming-03-applied.png`).
- **Rollback normalization and verify restoration.** Click the dialog button containing `撤销上次整理（`, then click `撤销整理` in the `ConfirmDialog`. The `[role="status"]` banner updates to `整理结果 · 已撤销`. Read-only `library_get_paper` and host `fs.access` confirm the original `storedPath` is restored on disk (`library-naming-04-rolled-back.png`).
- **Close dialog.** Click `[role="dialog"] button[aria-label="关闭"]`. The dialog closes cleanly with zero uncaught renderer exceptions.

## Gotchas

- Default library settings ship with `autoRenameFiles: true` (`electron/backend/libraryStore.cjs`). A freshly imported fixture PDF may already conform to the default filename rule and show `0` renameable items unless metadata (`title` / `year` / `authors`) is updated before opening the normalization dialog.
- Native OS file pickers (`dialog.showOpenDialog`) triggered by clicking `导入 PDF` cannot be driven over CDP alone; fixture seeding via `library_import_pdfs` must be explicitly recorded in `actions.jsonl` as a seeding step, not as proof of the native OS picker.
- Clicking `撤销上次整理（...）` does not immediately roll back—it opens a modal `ConfirmDialog` (`撤销上次 PDF 文件名整理？`) whose confirmation button is `撤销整理`.
- Files locked by an external PDF viewer on Windows report `failed-locked` (`文件正被外部程序占用，已跳过`); keep the target PDF closed in external tools during verification.
