# Reader dual PDF compare

Reader dual PDF compare lets a user open a local library paper in the reader, attach a RetainPDF-translated PDF whose page count aligns with the original, view both PDFs side by side in `PDF 对照` mode, and toggle synchronized page scrolling between panes.

## Sub-features

- `reader-open-original` opens a library paper in the reader and renders the original PDF canvas.
- `compare-empty-prompt` displays the `尚未附加翻译版 PDF` empty state with `用 RetainPDF 生成` and `附加翻译版 PDF` actions when no translated PDF is attached.
- `compare-dual-render` renders both the original PDF pane and the `翻译版 PDF` pane side by side once a translated PDF is attached.
- `compare-scroll-sync` toggles `滚动同步` on and off to link or unlink page scrolling between the original and translated PDF panes.

## How to get to it (user POV)

- Open a paper from `文库` by double-clicking `[data-paper-row-id]` or clicking `打开阅读` in the paper details pane.
- Ensure the reader header stage is `阅读` (`button[aria-label="阅读"]`), then click `PDF 对照` (`button[aria-label="PDF 对照"]`) in the reading mode switcher (`单栏 PDF` / `PDF 双栏` / `PDF 对照`).
- If no translated PDF is attached yet, click `附加翻译版 PDF` or `用 RetainPDF 生成` in the right pane (`TranslatedPdfPane`), or attach a translated PDF via the paper's attachment controls.
- Use the `滚动同步` pill button in the `翻译版 PDF` toolbar to toggle linked scrolling.

## Driving it with verify-paperquay

Preconditions:

- An isolated PaperQuay instance is running and `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` reports `ok: true`.
- Runtime fixtures `audit-simple.pdf` (original) and `audit-chinese-cid.pdf` (translated CID Chinese PDF) exist under `<userDataDir>/PaperQuay/verify-fixtures/`.

- **Run automated journey.** Execute `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id <id> --journey reader-compare`. The command exits `0` and writes `reader-compare-01..03.png` plus `actions.jsonl` into `.tmp-work/verify-evidence/<id>/`.
- **Seed translated PDF attachment.** Ensure a fixture paper is imported, then attach `audit-chinese-cid.pdf` via `library_add_attachment` (`kind: "translated-pdf"`, `language: "zh-CN"`) and reload so the library paper carries both original and translated PDFs. (Because native `select_pdf_file` cannot be driven via CDP, the attachment seeding step is logged explicitly in `actions.jsonl`.)
- **Open paper in reader.** Switch to `button[aria-label="文库"]` and dispatch `dblclick` on `[data-paper-row-id="<paperId>"]`. Wait until a visible `.paperquay-pdf-linked[data-pdf-phase="page-rendered"]` container appears (`reader-compare-01-reader-open.png`).
- **Switch to dual PDF compare.** Click `button[aria-label="阅读"]` if needed, then click `button[aria-label="PDF 对照"]`. Wait until at least two visible `.paperquay-pdf-linked[data-pdf-phase="page-rendered"]` containers render simultaneously and `翻译版 PDF` is visible in the right toolbar (`reader-compare-02-compare-rendered.png`).
- **Toggle scroll sync.** Locate the visible button containing `滚动同步`, record its `title` (`滚动同步已开启，点击关闭`), click it, verify `title` changes (`滚动同步已关闭，点击开启`), then click once more to restore enabled state (`reader-compare-03-sync-toggled.png`).

## Gotchas

- `PDF 对照` (`button[aria-label="PDF 对照"]`) is disabled for standalone PDFs opened outside the local library; its accessible label changes to `PDF 对照（本地文献可附加翻译版 PDF）` when disabled.
- `audit-chinese-cid.pdf` uses unembedded CID fonts (`STSong-Light` / `UniGB-UCS2-H`) and depends on pdf.js `cmaps` bundled in `dist/`. If the right pane stalls before `data-pdf-phase="page-rendered"`, inspect console errors for missing `cmaps`.
- `library_add_attachment` enforces `pathPolicy.isReadAllowed(sourcePath)`. Fixture PDFs placed under `<userDataDir>/PaperQuay/verify-fixtures/` are automatically inside `appPaths.dataDir`; arbitrary paths outside `dataDir` will be rejected unless authorized through a native file dialog.
- When the reader window is in immersive mode with pane toolbars hidden, the `翻译版 PDF` toolbar (including `滚动同步`) is suppressed until toolbars are visible again.
