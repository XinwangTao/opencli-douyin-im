# install.ps1 - copy the repo's Douyin IM adapters into the opencli user CLI dir.
#
# Copies ONLY the seven files this repo owns (im.js / inbox.js / messages.js /
# group-announcements.js / group-members.js / comments.js / group-send.js). Every
# other adapter in the target directory (hotlist.js, detail.js, publish.js, ...)
# is a user-local override and is never touched, moved or deleted by this script.
#
# Static validation only: `opencli adapter check` never opens a browser, and this
# script refuses to run inbox/messages/group-* (that is verify.ps1's job).
#
# Usage:
#   pwsh -NoProfile -File scripts\install.ps1
#   pwsh -NoProfile -File scripts\install.ps1 -DryRun
#   pwsh -NoProfile -File scripts\install.ps1 -Force
#   pwsh -NoProfile -File scripts\install.ps1 -Target D:\other\.opencli\clis\douyin

[CmdletBinding()]
param(
    [string]$Target = '',
    [switch]$Force,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\_common.ps1"

function Fail-Usage {
    param([string]$Message, [int]$Code = 2)
    Write-Host "[install] ERROR $Message" -ForegroundColor Red
    exit $Code
}

$repoRoot = Get-DyImRepoRoot
$srcDir = Get-DyImSrcDir
if ([string]::IsNullOrWhiteSpace($Target)) { $Target = Get-DyImDefaultTarget }
$Target = [System.IO.Path]::GetFullPath($Target)

Write-DyImBanner 'install douyin IM adapters'
if ($DryRun) { Write-Host '(dry run: nothing will be written)' -ForegroundColor Cyan }
Write-Host "repo : $repoRoot"
Write-Host "src  : $srcDir"
Write-Host "dest : $Target"
Write-Host "mode : $(if ($Force) { 'force' } else { 'safe (refuse to overwrite modified files)' })"

if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) {
    Fail-Usage "source directory not found: $srcDir"
}

$files = Get-DyImAdapterFiles
$missingSrc = @()
foreach ($f in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $srcDir $f) -PathType Leaf)) { $missingSrc += $f }
}
if ($missingSrc.Count -gt 0) {
    Fail-Usage "repo is incomplete, missing src\douyin\$($missingSrc -join ', ')"
}

if (-not (Test-Path -LiteralPath $Target -PathType Container)) {
    if ($DryRun) {
        Write-Host ''
        Write-Host "[dry-run] target directory does not exist and would be created: $Target" -ForegroundColor Yellow
    } elseif ($Force) {
        New-Item -ItemType Directory -Path $Target -Force | Out-Null
        Write-Host "[install] created target directory: $Target" -ForegroundColor Yellow
    } else {
        Fail-Usage "target directory not found: $Target`nRun any opencli command once so opencli creates it, pass -Target, or pass -Force to create it."
    }
}

# ---------------------------------------------------------------------------
# Plan
# ---------------------------------------------------------------------------
$plan = @()
foreach ($f in $files) {
    $srcPath = Join-Path $srcDir $f
    $dstPath = Join-Path $Target $f
    $srcStats = Get-DyImFileStats $srcPath
    $dstStats = Get-DyImFileStats $dstPath
    if ($null -eq $dstStats) {
        $plan += [pscustomobject]@{ File = $f; Action = 'new'; Src = $srcStats; Dst = $null; Note = '' }
        continue
    }
    $srcHash = Get-DyImFileHash $srcPath
    $dstHash = Get-DyImFileHash $dstPath
    if ($srcHash -eq $dstHash) {
        $plan += [pscustomobject]@{ File = $f; Action = 'unchanged'; Src = $srcStats; Dst = $dstStats; Note = '' }
        continue
    }
    $note = "src $(Format-DyImStats $srcStats) -> dest $(Format-DyImStats $dstStats)"
    if ($Force) {
        $plan += [pscustomobject]@{ File = $f; Action = 'overwrite'; Src = $srcStats; Dst = $dstStats; Note = $note }
    } else {
        $plan += [pscustomobject]@{ File = $f; Action = 'refused'; Src = $srcStats; Dst = $dstStats; Note = $note }
    }
}

Write-DyImBanner 'plan'
foreach ($p in $plan) {
    switch ($p.Action) {
        'new'       { Write-Host ("  copy     {0,-24} ({1})" -f $p.File, (Format-DyImStats $p.Src)) -ForegroundColor Green }
        'unchanged' { Write-Host ("  unchanged {0,-24} already identical" -f $p.File) }
        'overwrite' { Write-Host ("  update   {0,-24} {1}" -f $p.File, $p.Note) -ForegroundColor Yellow }
        'refused'   { Write-Host ("  REFUSED  {0,-24} {1}" -f $p.File, $p.Note) -ForegroundColor Red }
    }
}

$refused = @($plan | Where-Object { $_.Action -eq 'refused' })
if ($refused.Count -gt 0) {
    Write-Host ''
    Write-Host "  $($refused.Count) file(s) differ from the repo and -Force was not given." -ForegroundColor Red
    Write-Host '  The installed copy was probably edited by hand.' -ForegroundColor Red
    Write-Host '  Either pull your edits back into the repo (pwsh scripts\sync-back.ps1),' -ForegroundColor Red
    Write-Host '  or re-run with -Force to discard them and install the repo version.' -ForegroundColor Red
}

if ($DryRun) {
    $new = @($plan | Where-Object { $_.Action -ne 'unchanged' -and $_.Action -ne 'refused' }).Count
    Write-Host ''
    Write-Host "[dry-run] would write $new file(s), skip $(@($plan | Where-Object { $_.Action -eq 'unchanged' }).Count) unchanged, block $($refused.Count) differing." -ForegroundColor Cyan
    Write-Host '[dry-run] no files were changed. Re-run without -DryRun to apply.'
    exit 0
}

# ---------------------------------------------------------------------------
# Apply
# ---------------------------------------------------------------------------
$applied = 0
$failed = @()
foreach ($p in $plan) {
    if ($p.Action -ne 'new' -and $p.Action -ne 'overwrite') { continue }
    $srcPath = Join-Path $srcDir $p.File
    $dstPath = Join-Path $Target $p.File
    try {
        Copy-Item -LiteralPath $srcPath -Destination $dstPath -Force
        $srcHash = Get-DyImFileHash $srcPath
        $dstHash = Get-DyImFileHash $dstPath
        if ($srcHash -ne $dstHash) { throw 'post-copy hash mismatch' }
        $applied++
        Write-Host ("  copied {0} -> {1}" -f $srcPath, $dstPath) -ForegroundColor Green
    } catch {
        $failed += $p.File
        Write-Host ("  FAILED to copy {0}: {1}" -f $p.File, $_.Exception.Message) -ForegroundColor Red
    }
}
Write-Host ''
Write-Host "applied: $applied copied, $(@($plan | Where-Object { $_.Action -eq 'unchanged' }).Count) unchanged, $($refused.Count) refused, $($failed.Count) failed"

# ---------------------------------------------------------------------------
# Static adapter check (no browser)
# ---------------------------------------------------------------------------
Write-DyImBanner 'opencli adapter check (static, no browser)'
$checkBad = 0
try {
    $opencli = Resolve-DyImOpencli
    $checkResults = Invoke-DyImAdapterCheck -Opencli $opencli
    $checkBad = Write-DyImAdapterCheckReport $checkResults
} catch {
    Write-Host "  [skip] adapter check could not run: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host '         files were installed; run the check later once opencli is on PATH.' -ForegroundColor Yellow
}

Write-DyImBanner 'next'
Write-Host '  Desk-check the live commands (serial, takes a while the first time):'
Write-Host '    pwsh -NoProfile -File scripts\verify.ps1'
Write-Host '    pwsh -NoProfile -File scripts\verify.ps1 -Group "Pcb" -TimeoutSec 110'
Write-Host '  First run cold? Warm the shared tab once with a foreground window:'
Write-Host '    opencli douyin inbox --window foreground'

if ($refused.Count -gt 0 -or $failed.Count -gt 0 -or $checkBad -gt 0) { exit 1 }
exit 0
