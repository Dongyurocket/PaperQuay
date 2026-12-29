# PaperQuay v{{VERSION}}

## 中文

此补丁适用于 Windows x64。

- Windows 知识图谱关系文件遇到短暂打开冲突时会有限重试，降低并发更新期间的图谱读取失败。持续错误仍会明确报告。
- 发版前可运行 `npm run release:preflight`，检查版本与发布说明，并按候选改动运行相关专项。
- Release 会复用同一提交已通过的 `main` Build。没有完整匹配结果时执行全量源码验证，可信 Build 失败时阻断发布。
- Release 摘要会记录源码验证选择、安装包与升级检查结果，以及各阶段耗时。

## English

This patch applies to Windows x64.

- Windows knowledge-graph relation reads now retry brief file-open conflicts, reducing read failures during concurrent updates. Persistent errors remain explicitly reported.
- Run `npm run release:preflight` before release to check version and release notes and run regression suites selected from the candidate changes.
- Release reuses a successful `main` Build for the same commit. It runs full source verification when a complete matching result is unavailable and blocks publication when a trusted Build fails.
- Release summaries record the source-verification decision, installer and upgrade checks, and phase timings.
