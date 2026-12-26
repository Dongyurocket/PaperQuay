import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const source = readFileSync(path.resolve('installer.nsh'), 'utf8');

test('installer passes $INSTDIR via environment variable and matches directory boundary, not prefix', () => {
  // 必须通过内核环境变量传递 $INSTDIR，避免路径含单引号（如 O'Brien）破坏 PowerShell 语法或导致注入。
  assert.match(
    source,
    /System::Call\s+'kernel32::SetEnvironmentVariable\(t "PAPERQUAY_INSTDIR",\s*t r0\)'/,
    'must export $INSTDIR via SetEnvironmentVariable using register r0',
  );
  // 同前缀目录（PaperQuay Beta / PaperQuay-old）不能被当成当前安装目录。
  assert.match(
    source,
    /\[IO\.Path\]::GetDirectoryName\(\$\$_\.Path\) -ieq \$\$env:PAPERQUAY_INSTDIR/,
    'must compare the executable directory with $$env:PAPERQUAY_INSTDIR',
  );
  assert.equal(
    /'\$INSTDIR'/.test(source),
    false,
    'must never interpolate $INSTDIR directly inside PowerShell single quotes',
  );
  assert.equal(
    /\.Path\.StartsWith\(/.test(source),
    false,
    'prefix StartsWith would match PaperQuay Beta',
  );
});

test('installer never falls back to killing by process name', () => {
  assert.equal(/KillProcess\s+.*PaperQuay\.exe/.test(source), false);
  assert.match(source, /Stop-Process -Id \$\$_\.ProcessId/);
});

test('installer PowerShell boundary predicate parses cleanly when PAPERQUAY_INSTDIR contains an apostrophe', { skip: process.platform !== 'win32' }, () => {
  const apostropheDir = "C:\\Users\\O'Brien\\AppData\\Local\\Programs\\PaperQuay";
  const script = [
    "$sample = [pscustomobject]@{ Path = \"C:\\Users\\O'Brien\\AppData\\Local\\Programs\\PaperQuay\\PaperQuay.exe\" }",
    "$sibling = [pscustomobject]@{ Path = \"C:\\Users\\O'Brien\\AppData\\Local\\Programs\\PaperQuay Beta\\PaperQuay.exe\" }",
    '$matched = @($sample, $sibling | ? {$_.Path -and [IO.Path]::GetDirectoryName($_.Path) -ieq $env:PAPERQUAY_INSTDIR})',
    'if ($matched.Count -eq 1 -and $matched[0].Path -eq $sample.Path) { exit 0 } else { exit 2 }',
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-C', script], {
    env: { ...process.env, PAPERQUAY_INSTDIR: apostropheDir },
    stdio: 'pipe',
  });
});
