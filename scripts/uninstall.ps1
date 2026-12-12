# uninstall.ps1 - remove ONLY the seven adapters this repo owns from a target dir.
#
# Safety rules:
#   * It deletes exactly im.js / inbox.js / messages.js / group-announcements.js /
#     group-members.js / comments.js / group-send.js. Nothing else is enumerated,
#     globbed or removed.
#   * A file that no longer matches the repo copy (hand-edited in the install dir)
#     is kept unless -Force is given, so local fixes are never lost silently.
#   * NEVER use `opencli adapter reset douyin` instead of this script: reset wipes
#     the whole user override directory, including hotlist.js and the other
#     local adapters that this repo does not ship.
#
# Usage:
#   pwsh -NoProfile -File scripts\uninstall.ps1 -DryRun
#   pwsh -NoProfile -File scripts\uninstall.ps1
#   pwsh -NoProfile -File scripts\uninstall.ps1 -Force

[CmdletBinding()]
param(
    [string]$Target = '',
    [switch]$Force,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\_common.ps1"

$repoRoot = Get-DyImRepoRoot
$srcDir = Get-DyImSrcDir
if ([string]::IsNullOrWhiteSpace($Target)) { $Target = Get-DyImDefaultTarget }
$Target = [System.IO.Path]::GetFullPath($Target)

Write-DyImBanner 'uninstall douyin IM adapters'
if ($DryRun) { Write-Host '(dry run: nothing will be deleted)' -ForegroundColor Cyan }
Write-Host "repo : $repoRoot"
Write-Host "dest : $Target"
Write-Host 'scope: 7 files only (im.js, inbox.js, messages.js, group-announcements.js, group-members.js, comments.js, group-send.js)'

if (-not (Test-Path -LiteralPath $Target -PathType Container)) {
    Write-Host ''
    Write-Host "[uninstall] nothing to do: target directory not found: $Target" -ForegroundColor Yellow
    exit 0
}

$files = Get-DyImAdapterFiles

$plan = @()
foreach ($f in $files) {
    $dstPath = Join-Path $Target $f
    $srcPath = Join-Path $srcDir $f
    if (-not (Test-Path -LiteralPath $dstPath -PathType Leaf)) {
        $plan += [pscustomobject]@{ File = $f; Action = 'absent'; Src = $null; Dst = $null }
        continue
    }
    $dstStats = Get-DyImFileStats $dstPath
    $srcStats = Get-DyImFileStats $srcPath
    $dstHash = Get-DyImFileHash $dstPath
    $srcHash = Get-DyImFileHash $srcPath
    if ($srcHash -and $dstHash -eq $srcHash) {
        $plan += [pscustomobject]@{ File = $f; Action = 'delete'; Src = $srcStats; Dst = $dstStats }
    } elseif ($Force) {
        $plan += [pscustomobject]@{ File = $f; Action = 'delete-forced'; Src = $srcStats; Dst = $dstStats }
    } else {
        $plan += [pscustomobject]@{ File = $f; Action = 'keep-differs'; Src = $srcStats; Dst = $dstStats }
    }
}

Write-DyImBanner 'plan'
foreach ($p in $plan) {
    switch ($p.Action) {
        'absent'        { Write-Host ("  absent       {0,-24} not installed, nothing to delete" -f $p.File) }
        'delete'        { Write-Host ("  delete       {0,-24} ({1})" -f $p.File, (Format-DyImStats $p.Dst)) -ForegroundColor Yellow }
        'delete-forced' { Write-Host ("  del-forced   {0,-24} differs from repo ({1})" -f $p.File, (Format-DyImStats $p.Dst)) -ForegroundColor Red }
        'keep-differs'  { Write-Host ("  KEEP         {0,-24} differs from repo ({1}) - use -Force to delete" -f $p.File, (Format-DyImStats $p.Dst)) -ForegroundColor Red }
    }
}

$deletes = @($plan | Where-Object { $_.Action -eq 'delete' -or $_.Action -eq 'delete-forced' })
$keeps = @($plan | Where-Object { $_.Action -eq 'keep-differs' })

Write-Host ''
Write-Host '  Will NOT touch (user-local adapters, verified untouched):' -ForegroundColor Cyan
$others = @()
if (Test-Path -LiteralPath $Target) {
    foreach ($item in (Get-ChildItem -LiteralPath $Target -File -Filter '*.js')) {
        if ($files -notcontains $item.Name) { $others += $item.Name }
    }
}
$others = $others | Sort-Object
if ($others.Count -gt 0) {
    Write-Host ("    {0}" -f ($others -join ', ')) -ForegroundColor Cyan
} else {
    Write-Host '    (none)' -ForegroundColor Cyan
}
if ($others -contains 'hotlist.js') {
    Write-Host '    hotlist.js present and preserved.' -ForegroundColor Green
}

Write-Host ''
Write-Host '  DO NOT run `opencli adapter reset douyin` to undo this install:' -ForegroundColor Yellow
Write-Host '  reset removes EVERY user adapter in that directory (hotlist.js, detail.js,' -ForegroundColor Yellow
Write-Host '  publish.js, ...), not just the seven this repo ships.' -ForegroundColor Yellow

if ($DryRun) {
    Write-Host ''
    Write-Host "[dry-run] would delete $($deletes.Count) file(s), keep $($keeps.Count) differing file(s)." -ForegroundColor Cyan
    Write-Host '[dry-run] no files were deleted.'
    exit 0
}

$deleted = 0
$failed = @()
foreach ($p in $deletes) {
    $dstPath = Join-Path $Target $p.File
    try {
        Remove-Item -LiteralPath $dstPath -Force -ErrorAction Stop
        $deleted++
        Write-Host ("  deleted {0}" -f $dstPath) -ForegroundColor Green
    } catch {
        $failed += $p.File
        Write-Host ("  FAILED to delete {0}: {1}" -f $p.File, $_.Exception.Message) -ForegroundColor Red
    }
}

Write-Host ''
Write-Host "removed: $deleted / $($deletes.Count)  kept: $($keeps.Count)  failed: $($failed.Count)"

if ($keeps.Count -gt 0) {
    Write-Host ''
    Write-Host '  Some files were kept because they differ from the repo copy.' -ForegroundColor Red
    Write-Host '  Pull the edits into the repo first (pwsh scripts\sync-back.ps1),' -ForegroundColor Red
    Write-Host '  or re-run with -Force to delete them anyway.' -ForegroundColor Red
}

if ($failed.Count -gt 0 -or $keeps.Count -gt 0) { exit 1 }
exit 0
