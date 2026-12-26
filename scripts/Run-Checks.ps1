$ErrorActionPreference = 'Stop'
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $repoRoot

function Invoke-Gate {
  param([string]$Command, [Parameter(ValueFromRemainingArguments)] [string[]]$Arguments)
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command $Arguments failed with exit code $LASTEXITCODE"
  }
}

$profileDir = Join-Path $repoRoot ('.tmp-work/checks-' + [guid]::NewGuid())
$previous = @{}
New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
try {
  foreach ($key in 'APPDATA','LOCALAPPDATA','TEMP','TMP','PAPERQUAY_AXE','PAPERQUAY_READER_LAYOUT') {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key)
  }
  $env:APPDATA = $env:LOCALAPPDATA = $env:TEMP = $env:TMP = $profileDir
  Invoke-Gate npm audit '--omit=dev' '--audit-level=high'
  Invoke-Gate npm run lint
  Invoke-Gate npm run build
  Invoke-Gate npm run mcp:bundle
  Invoke-Gate node scripts/mcp-doctor.cjs '--ci'
  Invoke-Gate npm run version:check
  Invoke-Gate npm test
  $env:PAPERQUAY_AXE = '1'
  Invoke-Gate node '--test' tests/axeAudit.test.mjs
  $env:PAPERQUAY_READER_LAYOUT = '1'
  Invoke-Gate node '--test' tests/mineruReaderLayout.test.mjs
  Invoke-Gate npm run verify:desktop
  Invoke-Gate node electron/build.cjs '--win' '--x64' '--publish' never '--dir'
  Invoke-Gate git diff '--check'
} finally {
  foreach ($key in $previous.Keys) {
    [Environment]::SetEnvironmentVariable($key, $previous[$key])
  }
  Remove-Item -LiteralPath $profileDir -Recurse -Force
}

Write-Host 'All checks passed.' -ForegroundColor Green
