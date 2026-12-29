# Sidebar Q&A and research mode

Sidebar Q&A and research mode lets a reader open the right-hand Q&A assistant beside an open PDF, invoke built-in `/` research commands from the composer slash menu, distinguish one-click `optional` modes (`/xray`) from input-gated `required` modes (`/idea`), and exit research mode cleanly.

## Sub-features

- `qa-open-panel` expands the reader's right-hand `问答` assistant panel and reveals the composer textarea.
- `qa-slash-menu` opens the `#qa-slash-menu[role="listbox"]` command menu when typing `/` in `.pq-chat-composer textarea`.
- `qa-optional-mode` activates `/xray` (`白板深度精读`), displays `可直接运行` in `[data-testid="qa-research-status"]`, and enables `button[data-testid="qa-send"]` even with empty composer text.
- `qa-required-mode` activates `/idea` (`选题与假设压测`), displays `需输入素材` in `[data-testid="qa-research-status"]`, and disables `button[data-testid="qa-send"]` while composer text is empty.
- `qa-exit-mode` exits the active research mode via `button[aria-label="退出科研模式"]` and removes the status bar.

## How to get to it (user POV)

- Open any paper in the reader (`文库` → double-click `[data-paper-row-id]`).
- Click the `问答` icon (`button[title="问答"]`) on the far-right activity rail of the reader (if detached into a floating window, the title becomes `问答（已独立弹出，点击停靠回右侧）` and clicking docks it back).
- Activate a research mode via any of four UI paths:
  - Type `/` in `.pq-chat-composer textarea` to open `#qa-slash-menu[role="listbox"]` and choose an option (e.g., `/xray`, `/card`, `/audit`, `/synthesize`, `/idea`, `/polish`).
  - Click a card in the empty-chat grid `[data-testid="qa-empty-research-modes"]`.
  - Click `科研模式` (`button[aria-label="科研模式"]`) in wide composer layout, or `更多操作` (`button[aria-label="更多操作"]`) → `科研模式` in compact composer layout.

## Driving it with verify-paperquay

Preconditions:

- An isolated PaperQuay instance is running and `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs doctor --run-id <id>` reports `ok: true`.
- At least one paper is imported and open in the reader with `.paperquay-pdf-linked[data-pdf-phase="page-rendered"]`.

- **Run automated journey.** Execute `node docs/verification/verify-paperquay/scripts/verify-paperquay.mjs drive --run-id <id> --journey sidebar-qa`. The command exits `0` and writes `sidebar-qa-01..04.png` plus `actions.jsonl` into `.tmp-work/verify-evidence/<id>/`.
- **Open Q&A sidebar.** If `.pq-chat-composer textarea` is not already visible, click visible `button[title="问答"]` (or `button[title^="问答（"]`). Wait until `.pq-chat-composer textarea` is visible (`sidebar-qa-01-panel-open.png`).
- **Trigger slash menu.** Set `.pq-chat-composer textarea` value to `/` using React's native value setter plus an `input` event. Wait for `#qa-slash-menu[role="listbox"]` with visible `[role="option"]` rows (`sidebar-qa-02-slash-menu.png`).
- **Verify optional skill `/xray`.** Click the `#qa-slash-menu [role="option"]` containing `/xray`. Assert visible `[data-testid="qa-research-status"]` contains `白板深度精读` and `可直接运行`, and assert visible `.pq-chat-composer button[data-testid="qa-send"]` has `disabled === false` (`sidebar-qa-03-xray-ready.png`).
- **Verify required skill `/idea`.** Re-enter `/` in `.pq-chat-composer textarea`, wait for `#qa-slash-menu[role="listbox"]`, and click the `[role="option"]` containing `/idea`. Assert visible `[data-testid="qa-research-status"]` contains `选题与假设压测` and `需输入素材`, and assert visible `.pq-chat-composer button[data-testid="qa-send"]` has `disabled === true` (`sidebar-qa-04-idea-required.png`).
- **Exit research mode.** Click `[data-testid="qa-research-status"] button[aria-label="退出科研模式"]`. Confirm `[data-testid="qa-research-status"]` is no longer visible.

## Gotchas

- Because this verification run uses a fresh isolated profile with no live LLM API key configured, the journey verifies the slash menu, mode state bar, starter/input policy gating, and Send button enabled/disabled contract without sending a paid cloud request.
- `/synthesize` (`多篇 MECE 综述`) has `allowedScopes: ['selected', 'library']`; when RAG is off or scope is `current`, it displays a warning button (`当前范围不适用，切换至 选定文献`) and disables one-click run until scope is switched and at least one paper is selected.
- Always filter `.pq-chat-composer textarea` and `button[data-testid="qa-send"]` for visibility (`__pqIsVisible`): multi-tab reader sessions keep background tabs mounted in the DOM.
- Setting `.value` directly on a React controlled `<textarea>` without calling `HTMLTextAreaElement.prototype` value setter and dispatching `input` will not open `#qa-slash-menu`.
