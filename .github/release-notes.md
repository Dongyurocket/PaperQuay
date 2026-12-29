# PaperQuay v{{VERSION}}

## 中文

此补丁适用于 Windows x64。

- Windows 备份恢复在目录句柄短暂占用时会等待更长时间再切换目录，降低 SQLite 或 Electron 后台任务刚结束时的恢复失败概率。持续占用仍会保留安全回滚流程。
- 仓库新增 `npm run test:quick` 作为日常开发回归入口，完整测试套件仍用于发布前验证。
- 附加译版 PDF 时未提供语言会默认为 `zh-CN`。如需其他语言，请显式提供 BCP 47 标签，系统按该标签记录附件语言。
- 更换同一译版时省略语言会继承当前附件语言。显式清除语言（接口传入 `null`）后附件显示“语言待确认”，后续省略语言替换仍保留清除状态。
- 修改译版 PDF 的语言后，已打开的阅读器和对照栏会更新对应附件的语言标签，同时保留 PDF 表单中尚未保存的输入。多份译版共用文件路径时，也可以按附件选择所需版本。
- 用相同文件替换同一译版且未指定语言时，保留已确认的语言。单篇和批量修改语言后，受管 PDF 的文件名同步均遵循现有命名设置。
- 若旧版已将附件语言记为 `und`，请在文献详情的附件列表中核对文件名和版式，打开对应译版的菜单，点“更改语言或版式”，填写实际语言，预览并确认。

## English

This patch applies to Windows x64.

- Windows backup restore waits longer for short-lived directory handles before switching data directories, reducing failures while SQLite or Electron background work is shutting down. Persistent locks still use the existing safe rollback path.
- The repository now provides `npm run test:quick` for daily development checks, while the full suite remains part of release validation.
- New translated PDFs default to `zh-CN` when no language is provided. Provide a BCP 47 tag to use an explicit language override, and PaperQuay records that tag on the attachment.
- Replacing the same translation while omitting the language inherits the current attachment language. Explicitly clearing the language shows “Language pending confirmation”, and later replacements that omit the language preserve that cleared state.
- Changing a translated PDF’s language updates its label in the open reader and comparison pane while preserving unsaved PDF form input. You can select individual attachments even when several translations share a file path.
- Replacing a translation with the same file preserves its confirmed language when the replacement omits the language. Both individual and batch language changes follow your existing filename settings for managed PDFs.
- To correct an older attachment recorded as `und`, open the paper’s attachment list and identify the translation by filename and layout. Open its menu, choose **Change language or layout**, enter the actual language, preview the change, and confirm.
