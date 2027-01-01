# 笔记宪章摘要

## 三条根本原则

1. Tiptap `contentJson` 是正文的结构化事实源；Markdown/HTML 仅作交换形式。
2. 文献位置锚点及原文快照在编辑、AI 改写和格式往返中必须保真。
3. 提炼文字可改写；证据位置与原文快照不可改写。

## 八种页面类型与最低要求

| `pageKind` | 最低要求 |
|---|---|
| `paper-card` | 关联 `paperId`，包含「我的判断」 |
| `concept` | 有定义段，尽量关联来源锚点 |
| `synthesis` | 至少引用两篇文献 |
| `qa` | 有「证据位置」段 |
| `excerpt` | 必须带来源锚点 |
| `index` | 以双链目录为主，少写正文 |
| `log` | 最新条目在前，每条注明日期 |
| `overview` | 定期刷新研究状态 |

`type` 表示来源语义，`pageKind` 表示结构语义，不可互相替代。

## 命名、双链与摘录红线

- 概念页用术语命名；论文卡用「年份 第一作者 短题」；标签表横切主题，文件夹表归属。索引页链接目标而不复制正文。
- 双链优先按 `noteId` 解析，标题仅作快照；纯 Markdown 手写标题链接在重名或改名时可能失配。
- 摘录卡正文是提炼而非逐字复制；不得修改系统锚点及 `excerpt` 原文快照，不得补写来源没有的主张，推断须明确标注。
- 标题与正文不能同时为空，`type`/`pageKind` 须在白名单内，标签最多 30 个；`update_note`（CLI：`pq note update <noteId> --input-json @patch.json --json`）的 `content` 与 `contentJson` 互斥，含锚点正文无法安全改写时仅更新元数据；新建笔记可用 `pq note create --title "<title>" --content @card.md --page-kind paper-card --json`。
