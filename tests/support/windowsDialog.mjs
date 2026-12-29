// Windows 原生文件对话框自动化（UIAutomation），仅用于安装版验收。
// Electron 的 dialog.showOpenDialog 无法通过 CDP 控制，这里在独立的
// Windows PowerShell 5.1 进程里等待对话框、填写文件名并点“打开”。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PS_SCRIPT = String.raw`
param(
  [Parameter(Mandatory=$true)][int]$TargetProcessId,
  [Parameter(Mandatory=$true)][string]$FilePath,
  [int]$TimeoutSeconds = 30
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FixtureFileDialog {
  public delegate bool WindowCallback(IntPtr window, IntPtr state);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string name);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr state);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr parent, int id);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, int msg, IntPtr w, string value);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, int msg, IntPtr w, StringBuilder value);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, int msg, IntPtr w, IntPtr l);
  public static IntPtr FindDialog(uint pid) {
    IntPtr w = IntPtr.Zero;
    while ((w = FindWindowEx(IntPtr.Zero, w, "#32770", null)) != IntPtr.Zero) {
      uint owner;
      GetWindowThreadProcessId(w, out owner);
      if (owner == pid && IsWindowVisible(w)) return w;
    }
    return IntPtr.Zero;
  }
  public static IntPtr FilenameEdit(IntPtr dialog) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(dialog, (w,state) => {
      int id = GetDlgCtrlID(w);
      if ((id == 1148 || id == 1152 || id == 1001) && IsWindowVisible(w)) {
        var cls = new StringBuilder(32);
        GetClassName(w,cls,cls.Capacity);
        if (cls.ToString() == "Edit") { found = w; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string ReadText(IntPtr edit) {
    var text = new StringBuilder(32768);
    SendMessage(edit,13,(IntPtr)text.Capacity,text);
    return text.ToString();
  }
}
"@
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  $dialog = [FixtureFileDialog]::FindDialog($TargetProcessId)
  if ($dialog -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 150; continue }
  $edit = [FixtureFileDialog]::FilenameEdit($dialog)
  $open = [FixtureFileDialog]::GetDlgItem($dialog, 1)
  if ($edit -eq [IntPtr]::Zero -or $open -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 150; continue }
  # Shell can reset the filename as the initial directory finishes loading.
  Start-Sleep -Milliseconds 800
  try {
    $element = [System.Windows.Automation.AutomationElement]::FromHandle($edit)
    $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $pattern.SetValue($FilePath)
  } catch {
    [void][FixtureFileDialog]::SendMessage($edit, 12, [IntPtr]::Zero, $FilePath)
  }
  Start-Sleep -Milliseconds 250
  if ([FixtureFileDialog]::ReadText($edit) -cne $FilePath) { continue }
  [void][FixtureFileDialog]::PostMessage($open, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 600
  if (-not [FixtureFileDialog]::IsWindowVisible($dialog)) { Write-Output 'ok'; exit 0 }
}
throw "File picker did not accept the fixture path for process $TargetProcessId"
`;

export async function fillWindowsFileDialog({ processId, filePath, timeoutSeconds = 30 }) {
  if (process.platform !== 'win32') {
    throw new Error('Windows file dialog automation is only available on win32');
  }
  const scriptPath = path.join(os.tmpdir(), `pq-uia-${process.pid}-${Date.now()}.ps1`);
  await fs.writeFile(scriptPath, PS_SCRIPT, 'utf8');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', scriptPath,
        '-TargetProcessId', String(processId),
        '-FilePath', filePath,
        '-TimeoutSeconds', String(timeoutSeconds),
      ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: (timeoutSeconds + 10) * 1000 });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0 && stdout.includes('ok')) resolve();
        else reject(new Error(`UIAutomation failed (code ${code}): ${stderr || stdout}`));
      });
    });
  } finally {
    await fs.rm(scriptPath, { force: true });
  }
}
