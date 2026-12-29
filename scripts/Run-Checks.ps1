[CmdletBinding()]
param([switch]$Preflight, [switch]$ListOnly)

if ($ListOnly -and -not $Preflight) { throw '-ListOnly requires -Preflight' }
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..'))

function Invoke-Gate {
  param([string]$Command, [Parameter(ValueFromRemainingArguments)] [string[]]$Arguments)
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command $Arguments failed with exit code $LASTEXITCODE"
  }
}

$prefix = if ($Preflight) { 'gates-preflight-' } else { 'checks-' }
$profileDir = [IO.Path]::Combine($repoRoot, '.tmp-work', ($prefix + [guid]::NewGuid()))
$previous = @{}
[void][IO.Directory]::CreateDirectory($profileDir)
try {
  foreach ($key in 'APPDATA','LOCALAPPDATA','TEMP','TMP','PAPERQUAY_AXE','PAPERQUAY_READER_LAYOUT','PYTHONNOUSERSITE','PSModuleAnalysisCachePath') {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key)
  }
  $env:APPDATA = $env:LOCALAPPDATA = $env:TEMP = $env:TMP = $profileDir
  $env:PYTHONNOUSERSITE = '1'
  # Windows PowerShell resolves this once, potentially before the first gate.
  $env:PSModuleAnalysisCachePath = [IO.Path]::Combine($profileDir, 'ModuleAnalysisCache')
  Set-Location $repoRoot
  if ($Preflight) {
    $options = @()
    if ($ListOnly) { $options += '--list-only' }
    Invoke-Gate node scripts/release-preflight.cjs @options
    return
  }
  Invoke-Gate npm audit '--omit=dev' '--audit-level=high'
  Invoke-Gate npm run lint
  Invoke-Gate npm run build
  Invoke-Gate npm run mcp:bundle
  Invoke-Gate node scripts/mcp-doctor.cjs '--ci'
  Invoke-Gate npm run version:check
  Invoke-Gate npm test
  $previousPerf = $env:PAPERQUAY_PERF
  try {
    $env:PAPERQUAY_PERF = '1'
    Invoke-Gate node '--test' tests/graphSimilarityScale.test.mjs
  } finally {
    [Environment]::SetEnvironmentVariable('PAPERQUAY_PERF', $previousPerf)
  }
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
