/**
 * 渲染进程可调用的 IPC 命令白名单。
 *
 * `paperquay:invoke` 是单一通道，命令名在渲染层是字符串。没有白名单时，任何
 * 能执行脚本的页面都能尝试调用后端注册的任意命令。preload 与 main 均从同一份声明派生权限。
 *
 * 注意：`approve_write_path` 已删除。写权限只能由主进程文件对话框或应用
 * 配置中的已知目录授予，不能由渲染层自行声明。
 */
// 剪贴板文本上限：主进程与 preload（bundle 内联）共用同一份限制。
const MAX_CLIPBOARD_TEXT_LENGTH = 200000;

const { COMMAND_SCHEMAS, validateIpcArgs } = require('./ipcCommandRegistry.cjs');
const names = Object.keys(COMMAND_SCHEMAS);
const RENDERER_ALLOWED_COMMANDS = new Set(names);
const SYNCHRONOUS_RENDERER_COMMANDS = new Set(names.filter((name) => COMMAND_SCHEMAS[name].sync));
const MAIN_PROCESS_RENDERER_COMMANDS = new Set(names.filter((name) => COMMAND_SCHEMAS[name].main));

function isRendererCommandAllowed(command) {
  return typeof command === 'string' && RENDERER_ALLOWED_COMMANDS.has(command);
}

module.exports = {
  MAIN_PROCESS_RENDERER_COMMANDS,
  validateIpcArgs,
  MAX_CLIPBOARD_TEXT_LENGTH,
  RENDERER_ALLOWED_COMMANDS,
  SYNCHRONOUS_RENDERER_COMMANDS,
  isRendererCommandAllowed,
};
