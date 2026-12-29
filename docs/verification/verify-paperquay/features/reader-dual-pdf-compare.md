# Reader dual PDF compare

Reader dual PDF compare lets a user open a local library paper in the reader, attach a RetainPDF-translated PDF whose page count aligns with the original, view both PDFs side by side in `PDF 对照` mode, and toggle synchronized page scrolling between panes.

## Sub-features

- `reader-open-original` opens a library paper in the reader and renders the original PDF canvas.
- `compare-empty-prompt` displays `尚未附加译版 PDF` with actions for generating or attaching a translated PDF.
- `compare-dual-render` shows the original PDF and `译版 PDF` side by side once a translated PDF is attached.
- `compare-scroll-sync` toggles `滚动同步` on and off to link or unlink page scrolling between the original and translated PDF panes.

## How to get to it (user POV)

- Open a paper from `文库` by double-clicking `[data-paper-row-id]` or clicking `打开阅读` in the paper details pane.
- Ensure the reader header stage is `阅读` (`button[aria-label="阅读"]`), then click `PDF 对照` (`button[aria-label="PDF 对照"]`) in the reading mode switcher (`单栏 PDF` / `PDF 双栏` / `PDF 对照`).
- Use `附加译版 PDF` in the right pane or the paper's attachment controls to attach an existing translation.
- Toggle `滚动同步` in the translated PDF toolbar. In a narrow pane, open `更多译版工具` to find it.

## Driving it with verify-paperquay

Preconditions:

- An isolated PaperQuay instance is running and `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` reports `ok: true`.
- Runtime fixtures `audit-simple.pdf` (original) and `audit-chinese-cid.pdf` (translated CID Chinese PDF) exist under `<userDataDir>/PaperQuay/verify-fixtures/`.

- **Run automated journey.** Execute `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id <id> --journey reader-compare`. The command exits `0` and writes `reader-compare-01..03.png` plus `actions.jsonl` into `.tmp-work/verify-evidence/<id>/`.
- **Seed translated PDF attachment.** Ensure a fixture paper is imported, then attach `audit-chinese-cid.pdf` via `library_add_attachment` (`kind: "translated-pdf"`, `language: "zh-CN"`) and reload so the library paper carries both original and translated PDFs. (Because native `select_pdf_file` cannot be driven via CDP, the attachment seeding step is logged explicitly in `actions.jsonl`.)
- **Open paper in reader.** Switch to `button[aria-label="文库"]` and dispatch `dblclick` on `[data-paper-row-id="<paperId>"]`. Wait until a visible `.paperquay-pdf-linked[data-pdf-phase="page-rendered"]` container appears (`reader-compare-01-reader-open.png`).
- **Switch to PDF comparison.** From `阅读`, click `PDF 对照`. Check that both panes render a page and the translated PDF toolbar shows the page indicator (`reader-compare-02-compare-rendered.png`).
- **Toggle scroll sync.** Read the initial pressed state. Toggle `滚动同步` through the visible button or the checked menu item in `更多译版工具`. Verify the state changes and toggle it back to the initial value (`reader-compare-03-sync-toggled.png`).

## Gotchas

- `PDF 对照` (`button[aria-label="PDF 对照"]`) is disabled for standalone PDFs opened outside the local library; its accessible label changes to `PDF 对照（本地文献可附加翻译版 PDF）` when disabled.
- `audit-chinese-cid.pdf` uses unembedded CID fonts (`STSong-Light` / `UniGB-UCS2-H`) and depends on pdf.js `cmaps` bundled in `dist/`. If the right pane stalls before `data-pdf-phase="page-rendered"`, inspect console errors for missing `cmaps`.
- `library_add_attachment` enforces `pathPolicy.isReadAllowed(sourcePath)`. Fixture PDFs placed under `<userDataDir>/PaperQuay/verify-fixtures/` are automatically inside `appPaths.dataDir`; arbitrary paths outside `dataDir` will be rejected unless authorized through a native file dialog.
- In immersive mode, show the pane toolbars to access `滚动同步`.
