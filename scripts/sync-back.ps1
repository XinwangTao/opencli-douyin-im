# sync-back.ps1 - pull the installed adapters back into the repo.
#
# Use this after you edited the adapters where they actually run
# (%USERPROFILE%\.opencli\clis\douyin) and want the repo to keep those edits.
# Prints a per-file diff summary (bytes / lines, before -> after) and only
# rewrites the seven files this repo owns.
#
# Usage:
#   pwsh -NoProfile -File scripts\sync-back.ps1 -DryRun
#   pwsh -NoProfile -File scripts\sync-back.ps1
#   pwsh -NoProfile -File scripts\sync-back.ps1 -Target D:\other\.opencli\clis\douyin
#
# Exit codes: 0 = synced (or nothing to sync), 1 = some file could not be synced,
#             2 = setup error.

[CmdletBinding()]
param(
    [string]$Target = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\_common.ps1"

$repoRoot = Get-DyImRepoRoot
$srcDir = Get-DyImSrcDir
if ([string]::IsNullOrWhiteSpace($Target)) { $Target = Get-DyImDefaultTarget }
$Target = [System.IO.Path]::GetFullPath($Target)

Write-DyImBanner 'sync-back installed adapters -> repo src'
if ($DryRun) { Write-Host '(dry run: repo files will not be rewritten)' -ForegroundColor Cyan }
Write-Host "repo : $srcDir"
Write-Host "from : $Target"

if (-not (Test-Path -LiteralPath $Target -PathType Container)) {
    Write-Host ''
    Write-Host "[sync-back] ERROR target directory not found: $Target" -ForegroundColor Red
    exit 2
}
if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) {
    Write-Host ''
    Write-Host "[sync-back] ERROR repo src directory not found: $srcDir" -ForegroundColor Red
    exit 2
}

$lockPath = $null
try {
    $lockPath = Enter-DyImLock
    $plan = @()
    foreach ($f in (Get-DyImAdapterFiles)) {
        $from = Join-Path $Target $f
        $to = Join-Path $srcDir $f
        $fromStats = Get-DyImFileStats $from
        $toStats = Get-DyImFileStats $to
        if ($null -eq $fromStats) {
            $plan += [pscustomobject]@{ File = $f; Action = 'missing'; From = $null; To = $toStats }
            continue
        }
        if ($null -ne $toStats -and (Get-DyImFileHash $from) -eq (Get-DyImFileHash $to)) {
            $plan += [pscustomobject]@{ File = $f; Action = 'unchanged'; From = $fromStats; To = $toStats }
            continue
        }
        $plan += [pscustomobject]@{ File = $f; Action = 'update'; From = $fromStats; To = $toStats }
    }

    Write-DyImBanner 'diff summary'
    foreach ($p in $plan) {
        switch ($p.Action) {
            'missing'   { Write-Host ("  MISSING   {0,-24} not present in target, repo copy kept ({1})" -f $p.File, (Format-DyImStats $p.To)) -ForegroundColor Red }
            'unchanged' { Write-Host ("  unchanged {0,-24} identical" -f $p.File) }
            'update'    {
                $from = if ($null -eq $p.From) { '<new>' } else { Format-DyImStats $p.From }
                $to = if ($null -eq $p.To) { '<none>' } else { Format-DyImStats $p.To }
                Write-Host ("  update    {0,-24} repo {1}  <-  installed {2}" -f $p.File, $to, $from) -ForegroundColor Yellow
            }
        }
    }

    $updates = @($plan | Where-Object { $_.Action -eq 'update' })
    $missing = @($plan | Where-Object { $_.Action -eq 'missing' })

    if ($missing.Count -gt 0) {
        Write-Host ''
        Write-Host "  $($missing.Count) file(s) are not installed, so there is nothing to pull back for them." -ForegroundColor Red
    }

    if ($DryRun) {
        Write-Host ''
        Write-Host "[dry-run] would update $($updates.Count) file(s) in src\douyin." -ForegroundColor Cyan
        Write-Host '[dry-run] no repo files were rewritten.'
        exit 0
    }

    if ($updates.Count -eq 0) {
        Write-Host ''
        Write-Host '  Repo is already identical to the installed adapters; nothing to do.' -ForegroundColor Green
        exit 0
    }

    Write-DyImBanner 'applying'
    $failed = @()
    foreach ($p in $updates) {
        $from = Join-Path $Target $p.File
        $to = Join-Path $srcDir $p.File
        try {
            Copy-Item -LiteralPath $from -Destination $to -Force
            if ((Get-DyImFileHash $from) -ne (Get-DyImFileHash $to)) { throw 'post-copy hash mismatch' }
            Write-Host ("  updated {0}" -f $to) -ForegroundColor Green
        } catch {
            $failed += $p.File
            Write-Host ("  FAILED {0}: {1}" -f $p.File, $_.Exception.Message) -ForegroundColor Red
        }
    }

    Write-Host ''
    Write-Host "  updated $($updates.Count - $failed.Count)/$($updates.Count) file(s)."
    Write-Host '  Next: re-run the syntax gate and the acceptance script:'
    Write-Host '    node --check src\douyin\*.js    (one call per file)'
    Write-Host '    pwsh -NoProfile -File scripts\verify.ps1'

    if ($failed.Count -gt 0) { exit 1 }
    exit 0
} finally {
    Exit-DyImLock $lockPath
}
