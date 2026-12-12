# verify.ps1 - "is the Douyin IM capability still working?" acceptance run.
#
# Runs the shipped commands SERIALLY (they share one warm `douyin` browser tab;
# running them concurrently steals the tab from each other and produces bogus
# failures): 6 browser commands (inbox, inbox --unread, messages,
# group-announcements, group-members, comments) + the static adapter check, and
# finally ONE write command as a DRY-RUN (group-send, never with --confirm).
# Prints PASS/FAIL/SKIP, the elapsed time and the key fields per step, then a
# summary table.
#
# group-send is the only write command here and it runs DRY-RUN ONLY: without
# --confirm it opens the conversation and READS the editor, it never types and
# never clicks send. The step additionally asserts `dry_run === true` and fails
# LOUDLY if the response ever reports `sent === true` / a missing dry_run flag,
# so a future edit that turns this acceptance script into a sender cannot pass
# silently. -SkipGroupSend keeps verify away from write commands entirely.
#
# Serial + shared lock: two verify runs (or a verify and a sync-back) must never
# run at the same time. The lock is %USERPROFILE%\.opencli\dy-im.lock (see
# _common.ps1); it is polled for up to 180s before giving up.
#
# Usage:
#   pwsh -NoProfile -File scripts\verify.ps1 -Group "<你的群名>"
#   pwsh -NoProfile -File scripts\verify.ps1 -Group "<你的群名>" -AwemeId <你的作品ID>
#   pwsh -NoProfile -File scripts\verify.ps1 -Group "<你的群名>" -TimeoutSec 110
#   pwsh -NoProfile -File scripts\verify.ps1 -Group "<你的群名>" -SkipAdapterCheck
#   pwsh -NoProfile -File scripts\verify.ps1 -Group "<你的群名>" -SkipGroupSend
#
# -Group is REQUIRED and has no default: name a conversation (group or 1:1) that
# exists in YOUR logged-in account, otherwise 4 of the 8 steps have nothing to
# point at. -AwemeId is OPTIONAL and has no default either: leave it out and the
# comments step is reported as SKIP instead of being run against a placeholder
# id; pass a video id that actually has comments to exercise the read path.
#
# Browser-bridge transients are retried ONCE, in place: a non-zero exit whose
# stdout/stderr matches a known bridge drop ("Detached while handling command",
# "Promise was collected", "detached_mid_command", "browser disconnected",
# "Extension disconnected") is retried after a 2s pause. Any other failure
# (66 = no rows, 2 = bad args, 75 = budget, a real parse error) is NOT retried:
# retrying those would hide a real bug. Each step records how often it was
# retried, the summary table has a Retried column, the last line prints
# retried=N so a flaky run can never look like a clean one-shot pass.
#
# Exit codes: 0 = every step PASS or SKIP, 1 = at least one FAIL, 2 = setup error.

[CmdletBinding()]
param(
    # No default on purpose: the repo ships without any real conversation name.
    # Pass a group (or 1:1) that exists in your own account.
    [string]$Group = '',
    # No default on purpose: never point the public repo at a real video id.
    # Leave empty -> the comments step is SKIP. Pass a video with comments to
    # run that step for real (--limit 5 has to be fillable).
    [string]$AwemeId = '',
    [int]$TimeoutSec = 110,
    [switch]$SkipAdapterCheck,
    # Keeps verify away from write commands entirely: the group-send dry-run step
    # is reported as SKIP and counted in the summary instead of being run.
    [switch]$SkipGroupSend,
    [int]$LockTimeoutSec = 180
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\_common.ps1"

if ([string]::IsNullOrWhiteSpace($Group)) {
    Write-Host '[verify] ERROR -Group must not be empty: pass a conversation name that exists in your own account (e.g. -Group "我的群").' -ForegroundColor Red
    exit 2
}
if ($TimeoutSec -lt 20) {
    Write-Host "[verify] ERROR -TimeoutSec must be at least 20 (got $TimeoutSec)." -ForegroundColor Red
    exit 2
}

try { $opencli = Resolve-DyImOpencli } catch {
    Write-Host "[verify] ERROR $($_.Exception.Message)" -ForegroundColor Red
    exit 2
}

$rows = New-Object System.Collections.ArrayList
function Add-Row {
    param([string]$Name, [string]$Status, [int]$Ms, [string]$Detail, $Step)
    # A retried step must never look like a clean one-shot pass: the annotation
    # goes into the live line AND the summary table.
    $retried = 0
    $retryTag = ''
    if ($null -ne $Step) {
        if ($null -ne $Step.PSObject.Properties['Retried']) { $retried = [int]$Step.Retried }
        if ($null -ne $Step.PSObject.Properties['RetryTag']) { $retryTag = [string]$Step.RetryTag }
    }
    $display = $Detail
    if ($retried -gt 0) {
        if ([string]::IsNullOrWhiteSpace($retryTag)) { $retryTag = 'bridge-transient' }
        $display = '{0} (retried {1}x: {2})' -f $Detail, $retried, $retryTag
    }
    [void]$rows.Add([pscustomobject]@{
            Name     = $Name
            Status   = $Status
            Ms       = $Ms
            Detail   = $Detail
            Display  = $display
            Retried  = $retried
            RetryTag = $retryTag
        })
    $color = switch ($Status) { 'PASS' { 'Green' } 'FAIL' { 'Red' } default { 'Yellow' } }
    Write-Host ("  [{0}] {1,-28} {2,6} ms  {3}" -f $Status, $Name, $Ms, $display) -ForegroundColor $color
}

function Get-TextPreview {
    param($Value, [int]$Max = 24)
    if ($null -eq $Value) { return '' }
    $t = ([string]$Value) -replace "\s+", ' '
    if ($t.Length -gt $Max) { return $t.Substring(0, $Max) + '...' }
    return $t
}

# ---------------------------------------------------------------------------
# Browser-bridge transient retry.
#
# ONLY these signatures mean "the extension bridge dropped the command": they
# are transport failures, and the very same argv works again a moment later.
# Every other non-zero exit (66 = no rows, 2 = bad args, 75 = budget, a genuine
# parse error) is a real result and must NOT be retried - a retry there would
# paper over a real bug.
# ---------------------------------------------------------------------------
$script:DyImBridgeTransientPatterns = @(
    [pscustomobject]@{ Pattern = 'Detached while handling command'; Tag = 'detached' }
    [pscustomobject]@{ Pattern = 'Promise was collected'; Tag = 'promise-collected' }
    [pscustomobject]@{ Pattern = 'detached_mid_command'; Tag = 'detached_mid_command' }
    [pscustomobject]@{ Pattern = 'browser disconnected'; Tag = 'browser-disconnected' }
    [pscustomobject]@{ Pattern = 'Extension disconnected'; Tag = 'extension-disconnected' }
)
$script:DyImBridgeRetryDelaySec = 2

function Get-DyImBridgeTransientTag {
    param($Result)
    if ($null -eq $Result) { return $null }
    if ($Result.ExitCode -eq 0) { return $null }
    $text = "{0}`n{1}" -f $Result.Stdout, $Result.Stderr
    if ([string]::IsNullOrWhiteSpace($text)) { return $null }
    foreach ($p in $script:DyImBridgeTransientPatterns) {
        if ($text -imatch [regex]::Escape($p.Pattern)) { return $p.Tag }
    }
    return $null
}

# Runs one native command and retries it AT MOST once, only on a bridge drop.
# The result keeps the Invoke-DyImNative shape (ExitCode/Stdout/Stderr describe
# the FINAL attempt; DurationMs is the whole step, pause included) plus
# Retried (0/1), RetryTag and FirstAttempt so callers can report honestly.
function Invoke-VerifyStep {
    param(
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$Arguments = @()
    )
    $first = Invoke-DyImNative -Exe $Exe -Arguments $Arguments
    $tag = Get-DyImBridgeTransientTag $first
    if ($null -eq $tag) {
        $first | Add-Member -NotePropertyName Retried -NotePropertyValue 0 -Force
        $first | Add-Member -NotePropertyName RetryTag -NotePropertyValue '' -Force
        $first | Add-Member -NotePropertyName FirstAttempt -NotePropertyValue $null -Force
        return $first
    }
    Write-Host ("  [retry] browser bridge dropped the command ({0}) -> waiting {1}s, retrying once" -f $tag, $script:DyImBridgeRetryDelaySec) -ForegroundColor Yellow
    if ($script:DyImBridgeRetryDelaySec -gt 0) { Start-Sleep -Seconds $script:DyImBridgeRetryDelaySec }
    $second = Invoke-DyImNative -Exe $Exe -Arguments $Arguments
    $second | Add-Member -NotePropertyName Retried -NotePropertyValue 1 -Force
    $second | Add-Member -NotePropertyName RetryTag -NotePropertyValue $tag -Force
    $second | Add-Member -NotePropertyName FirstAttempt -NotePropertyValue $first -Force
    $second.DurationMs = [int]$first.DurationMs + [int]$second.DurationMs + ($script:DyImBridgeRetryDelaySec * 1000)
    return $second
}

# ---------------------------------------------------------------------------
# Setup: UTF-8 console decode for native stdout, browser command timeout, lock.
# ---------------------------------------------------------------------------
$previousConsoleEncoding = [Console]::OutputEncoding
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$previousTimeout = [Environment]::GetEnvironmentVariable($script:DyImTimeoutEnvVar, 'Process')
[Environment]::SetEnvironmentVariable($script:DyImTimeoutEnvVar, [string]$TimeoutSec, 'Process')

$lockPath = $null
$failed = 0
$skipped = 0
$slowestMs = 0

try {
    Write-DyImBanner 'verify douyin IM capability (read-only + group-send dry-run)'
    Write-Host "opencli     : $opencli"
    Write-Host "group       : $Group"
    Write-Host "aweme       : $(if ([string]::IsNullOrWhiteSpace($AwemeId)) { '(not given: comments step will be SKIP)' } else { $AwemeId })"
    Write-Host "group-send  : $(if ($SkipGroupSend) { 'SKIP (-SkipGroupSend)' } else { 'dry-run only (never --confirm)' })"
    Write-Host "timeout     : ${TimeoutSec}s  ($($script:DyImTimeoutEnvVar)=$TimeoutSec)"
    Write-Host 'order       : serial (the shipped commands share one warm browser tab)'
    Write-Host "repo src    : $(Get-DyImSrcDir)"

    # Informational preflight: what is actually installed right now.
    $target = Get-DyImDefaultTarget
    $srcDirForCompare = Get-DyImSrcDir
    $notInstalled = @()
    $differs = @()
    if (-not (Test-Path -LiteralPath $srcDirForCompare -PathType Container)) {
        Write-Host "[warn] repo source directory missing, cannot compare install: $srcDirForCompare" -ForegroundColor Yellow
    }
    foreach ($f in (Get-DyImAdapterFiles)) {
        $installed = Join-Path $target $f
        if (-not (Test-Path -LiteralPath $installed -PathType Leaf)) {
            $notInstalled += $f
            continue
        }
        $srcHash = Get-DyImFileHash (Join-Path (Get-DyImSrcDir) $f)
        if ($srcHash -and (Get-DyImFileHash $installed) -ne $srcHash) { $differs += $f }
    }
    if ($notInstalled.Count -gt 0) {
        Write-Host "[warn] not installed in ${target}: $($notInstalled -join ', ') -> run pwsh scripts\install.ps1" -ForegroundColor Yellow
    } elseif ($differs.Count -gt 0) {
        Write-Host "[warn] installed copies differ from the repo: $($differs -join ', ') -> install.ps1 or sync-back.ps1" -ForegroundColor Yellow
    } else {
        Write-Host "[ok] installed adapters match the repo ($target)" -ForegroundColor Green
    }

    $lockPath = Enter-DyImLock -TimeoutSec $LockTimeoutSec

    # -- 1. inbox -----------------------------------------------------------
    Write-DyImBanner '1/8 inbox'
    $r = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'inbox', '-f', 'json')
    $e = ConvertFrom-DyImEnvelope $r.Stdout
    $list = Get-DyImRows $e
    if ($r.ExitCode -ne 0) {
        Add-Row 'inbox' 'FAIL' $r.DurationMs ("exit={0} {1}" -f $r.ExitCode, (Get-DyImFailureDetail $r $e)) -Step $r
    } elseif ($list.Count -lt 1) {
        Add-Row 'inbox' 'FAIL' $r.DurationMs 'exit=0 but zero conversations returned' -Step $r
    } else {
        $required = @('index', 'name', 'last_message', 'time', 'unread', 'type', 'truncated')
        $missing = @()
        foreach ($field in $required) {
            if (-not (Test-DyImHasField $list[0] $field)) { $missing += $field }
        }
        if ($missing.Count -gt 0) {
            Add-Row 'inbox' 'FAIL' $r.DurationMs ("missing field(s) on row 1: {0}" -f ($missing -join ', ')) -Step $r
        } else {
            $unreadTotal = 0
            foreach ($row in $list) { $unreadTotal += (ConvertTo-DyImInt $row.unread 0) }
            $first = Get-TextPreview $list[0].name 20
            Add-Row 'inbox' 'PASS' $r.DurationMs ("rows={0} unread={1} first={2}" -f $list.Count, $unreadTotal, $first) -Step $r
            if ($r.DurationMs -gt $slowestMs) { $slowestMs = $r.DurationMs }
        }
    }

    # -- 2. inbox --unread ---------------------------------------------------
    Write-DyImBanner '2/8 inbox --unread'
    $r2 = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'inbox', '--unread', '-f', 'json')
    $e2 = ConvertFrom-DyImEnvelope $r2.Stdout
    $list2 = Get-DyImRows $e2
    if ($r2.ExitCode -eq 66) {
        Add-Row 'inbox --unread' 'SKIP' $r2.DurationMs 'exit=66: no unread conversations right now (not a failure)' -Step $r2
        $skipped++
    } elseif ($r2.ExitCode -ne 0) {
        Add-Row 'inbox --unread' 'FAIL' $r2.DurationMs ("exit={0} {1}" -f $r2.ExitCode, (Get-DyImFailureDetail $r2 $e2)) -Step $r2
    } elseif ($list2.Count -lt 1) {
        Add-Row 'inbox --unread' 'FAIL' $r2.DurationMs 'exit=0 but zero rows (should be exit 66 when nothing is unread)' -Step $r2
    } else {
        $bad = @($list2 | Where-Object { (ConvertTo-DyImInt $_.unread 0) -le 0 })
        if ($bad.Count -gt 0) {
            Add-Row 'inbox --unread' 'FAIL' $r2.DurationMs ("$($bad.Count)/$($list2.Count) rows have unread<=0") -Step $r2
        } else {
            $uSum = 0
            foreach ($row in $list2) { $uSum += (ConvertTo-DyImInt $row.unread 0) }
            Add-Row 'inbox --unread' 'PASS' $r2.DurationMs ("rows={0} all unread>0 total_unread={1}" -f $list2.Count, $uSum) -Step $r2
            if ($r2.DurationMs -gt $slowestMs) { $slowestMs = $r2.DurationMs }
        }
    }

    # -- 3. messages ---------------------------------------------------------
    Write-DyImBanner "3/8 messages `"$Group`""
    $r3 = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'messages', $Group, '-f', 'json')
    $e3 = ConvertFrom-DyImEnvelope $r3.Stdout
    $list3 = Get-DyImRows $e3
    if ($r3.ExitCode -ne 0) {
        Add-Row 'messages' 'FAIL' $r3.DurationMs ("exit={0} {1}" -f $r3.ExitCode, (Get-DyImFailureDetail $r3 $e3)) -Step $r3
    } elseif ($list3.Count -lt 1) {
        Add-Row 'messages' 'FAIL' $r3.DurationMs "exit=0 but zero messages for `"$Group`"" -Step $r3
    } else {
        Add-Row 'messages' 'PASS' $r3.DurationMs ("rows={0} last={1}" -f $list3.Count, (Get-TextPreview $list3[$list3.Count - 1].text 28)) -Step $r3
        if ($r3.DurationMs -gt $slowestMs) { $slowestMs = $r3.DurationMs }
    }

    # -- 4. group-announcements ---------------------------------------------
    Write-DyImBanner "4/8 group-announcements `"$Group`""
    $r4 = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'group-announcements', $Group, '-f', 'json')
    $e4 = ConvertFrom-DyImEnvelope $r4.Stdout
    $list4 = Get-DyImRows $e4
    if ($r4.ExitCode -eq 66) {
        Add-Row 'group-announcements' 'PASS' $r4.DurationMs 'exit=66: group has no announcement (expected outcome)' -Step $r4
        if ($r4.DurationMs -gt $slowestMs) { $slowestMs = $r4.DurationMs }
    } elseif ($r4.ExitCode -ne 0) {
        Add-Row 'group-announcements' 'FAIL' $r4.DurationMs ("exit={0} {1}" -f $r4.ExitCode, (Get-DyImFailureDetail $r4 $e4)) -Step $r4
    } else {
        $detail = if ($list4.Count -gt 0) { "rows=$($list4.Count) first=$(Get-TextPreview $list4[0].text 24)" } else { 'rows=0 (empty announcement list)' }
        Add-Row 'group-announcements' 'PASS' $r4.DurationMs $detail -Step $r4
        if ($r4.DurationMs -gt $slowestMs) { $slowestMs = $r4.DurationMs }
    }

    # -- 5. group-members ----------------------------------------------------
    Write-DyImBanner "5/8 group-members `"$Group`" --limit 5"
    $r5 = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'group-members', $Group, '--limit', '5', '-f', 'json')
    $e5 = ConvertFrom-DyImEnvelope $r5.Stdout
    $list5 = Get-DyImRows $e5
    if ($r5.ExitCode -ne 0) {
        Add-Row 'group-members' 'FAIL' $r5.DurationMs ("exit={0} {1}" -f $r5.ExitCode, (Get-DyImFailureDetail $r5 $e5)) -Step $r5
    } elseif ($list5.Count -lt 1) {
        Add-Row 'group-members' 'FAIL' $r5.DurationMs "exit=0 but zero members for `"$Group`"" -Step $r5
    } else {
        $problems = @()
        $total = ConvertTo-DyImInt $list5[0].total 0
        if ($total -le 0) { $problems += 'total<=0' }
        $expected = [Math]::Min(5, $(if ($total -gt 0) { $total } else { 5 }))
        if ($list5.Count -ne $expected) { $problems += "rows=$($list5.Count) expected=$expected" }
        $ids = @()
        foreach ($row in $list5) {
            $id = ''
            if (Test-DyImHasField $row 'user_id') { $id = ([string]$row.user_id).Trim() }
            if ([string]::IsNullOrWhiteSpace($id)) { $problems += 'empty user_id' } else { $ids += $id }
        }
        if ($ids.Count -ne @($ids | Sort-Object -Unique).Count) { $problems += 'duplicate user_id' }
        $truncatedValues = @($list5 | ForEach-Object { $_.truncated } | Sort-Object -Unique)
        if (-not ($truncatedValues.Count -eq 1 -and ($truncatedValues[0] -eq $true -or [string]$truncatedValues[0] -eq 'true'))) {
            $problems += "truncated=$($truncatedValues -join '/')  (expected true: limit is below the group size)"
        }
        $problems = @($problems | Select-Object -Unique)
        if ($problems.Count -gt 0) {
            Add-Row 'group-members' 'FAIL' $r5.DurationMs ("total=$total rows=$($list5.Count) :: " + ($problems -join '; ')) -Step $r5
        } else {
            Add-Row 'group-members' 'PASS' $r5.DurationMs ("total={0} rows={1} unique_user_id={2} truncated=true" -f $total, $list5.Count, $ids.Count) -Step $r5
            if ($r5.DurationMs -gt $slowestMs) { $slowestMs = $r5.DurationMs }
        }
    }

    # -- 6. comments ---------------------------------------------------------
    # A video with comments proves the whole read path (signed fetch + paging +
    # the summary columns). A video with NO comments returns exit 0 + [] on
    # purpose (see src/douyin/comments.js): that is a legitimate outcome of a
    # different -AwemeId, not a failure -> SKIP. exit 66 means the video is
    # missing/deleted/unreadable, which IS a failure here (unlike `inbox
    # --unread`, where 66 is "nothing unread"): do not blur the two.
    # No -AwemeId: SKIP this step rather than run it against a placeholder id
    # (a placeholder just fails somewhere confusing). Pass -AwemeId <你的作品ID>
    # to actually verify a video that has comments.
    if ([string]::IsNullOrWhiteSpace($AwemeId)) {
        Write-DyImBanner '6/8 comments (SKIPPED: no -AwemeId given)'
        Add-Row 'comments' 'SKIP' 0 '-AwemeId not given: 未提供 -AwemeId，跳过评论验收（pass -AwemeId <你的作品ID> to verify a commented video）'
        $skipped++
    } else {
        Write-DyImBanner "6/8 comments `"$AwemeId`" --limit 5"
        $r6 = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'comments', $AwemeId, '--limit', '5', '-f', 'json')
        $e6 = ConvertFrom-DyImEnvelope $r6.Stdout
        $list6 = Get-DyImRows $e6
        if ($r6.ExitCode -eq 66) {
            Add-Row 'comments' 'FAIL' $r6.DurationMs ("exit=66: video {0} missing/unreadable {1}" -f $AwemeId, (Get-DyImFailureDetail $r6 $e6)) -Step $r6
        } elseif ($r6.ExitCode -ne 0) {
            Add-Row 'comments' 'FAIL' $r6.DurationMs ("exit={0} {1}" -f $r6.ExitCode, (Get-DyImFailureDetail $r6 $e6)) -Step $r6
        } elseif ($list6.Count -lt 1) {
            Add-Row 'comments' 'SKIP' $r6.DurationMs ("exit=0 but 0 comments for aweme $AwemeId (该视频没有评论: not a failure; pass -AwemeId to verify a commented video)") -Step $r6
            $skipped++
        } else {
            $problems6 = @()
            $required6 = @('index', 'cid', 'user', 'text', 'time', 'total', 'has_more')
            $missing6 = @()
            foreach ($field in $required6) {
                foreach ($row in $list6) {
                    if (-not (Test-DyImHasField $row $field)) { $missing6 += $field; break }
                }
            }
            if ($missing6.Count -gt 0) { $problems6 += "missing field(s): $($missing6 -join ', ')" }
            $total6 = ConvertTo-DyImInt $list6[0].total 0
            if ($total6 -le 0) { $problems6 += 'total<=0' }
            # --limit 5 asks for 5 rows; a video with fewer comments than that is
            # still a healthy read, so expect min(5,total) like group-members does.
            $expected6 = [Math]::Min(5, $(if ($total6 -gt 0) { $total6 } else { 5 }))
            if ($list6.Count -ne $expected6) { $problems6 += "rows=$($list6.Count) expected=$expected6" }
            $problems6 = @($problems6 | Select-Object -Unique)
            if ($problems6.Count -gt 0) {
                Add-Row 'comments' 'FAIL' $r6.DurationMs ("total=$total6 rows=$($list6.Count) :: " + ($problems6 -join '; ')) -Step $r6
            } else {
                $hasMore6 = [string]$list6[0].has_more
                Add-Row 'comments' 'PASS' $r6.DurationMs ("total={0} rows={1} first={2} has_more={3}" -f $total6, $list6.Count, (Get-TextPreview $list6[0].text 20), $hasMore6) -Step $r6
                if ($r6.DurationMs -gt $slowestMs) { $slowestMs = $r6.DurationMs }
            }
        }
    }

    # -- 7. static adapter check --------------------------------------------
    Write-DyImBanner '7/8 opencli adapter check (static, no browser)'
    if ($SkipAdapterCheck) {
        Add-Row 'adapter check' 'SKIP' 0 '-SkipAdapterCheck given'
        $skipped++
    } else {
        $checkResults = Invoke-DyImAdapterCheck -Opencli $opencli
        $bad = Write-DyImAdapterCheckReport $checkResults
        if ($bad -gt 0) {
            Add-Row 'adapter check' 'FAIL' 0 "$bad/$(($checkResults).Count) command(s) reported errors"
        } else {
            Add-Row 'adapter check' 'PASS' 0 "$(($checkResults).Count)/$(($checkResults).Count) commands clean (errors=0)"
        }
    }

    # -- 8. group-send (DRY-RUN ONLY - the only write command, run last) -----
    # Never add --confirm here: without it group-send opens the conversation and
    # reads the editor (existence / emptiness / button state) without typing a
    # single character and without clicking send. The assertions below are the
    # tripwire: if a future edit ever made this a real send, `sent === true` (or
    # a missing dry_run flag) must fail LOUDLY instead of passing as a green run.
    Write-DyImBanner "8/8 group-send `"$Group`" (DRY-RUN, never --confirm)"
    if ($SkipGroupSend) {
        Add-Row 'group-send (dry-run)' 'SKIP' 0 '-SkipGroupSend given: no write command was invoked'
        $skipped++
    } else {
        $r8 = Invoke-VerifyStep -Exe $opencli -Arguments @('douyin', 'group-send', $Group, 'verify dry-run', '-f', 'json')
        $e8 = ConvertFrom-DyImEnvelope $r8.Stdout
        # group-send (dry-run) returns ONE object, not a row array.
        $d8 = $null
        if ($null -ne $e8 -and (@($e8.PSObject.Properties.Name) -contains 'data')) {
            $d8 = if ($e8.data -is [array]) { @($e8.data) | Select-Object -First 1 } else { $e8.data }
        }
        if ($r8.ExitCode -eq 66) {
            Add-Row 'group-send (dry-run)' 'FAIL' $r8.DurationMs ("exit=66: conversation `"$Group`" not found/unopenable {0}" -f (Get-DyImFailureDetail $r8 $e8)) -Step $r8
        } elseif ($r8.ExitCode -ne 0) {
            Add-Row 'group-send (dry-run)' 'FAIL' $r8.DurationMs ("exit={0} {1}" -f $r8.ExitCode, (Get-DyImFailureDetail $r8 $e8)) -Step $r8
        } elseif ($null -eq $d8) {
            Add-Row 'group-send (dry-run)' 'FAIL' $r8.DurationMs 'exit=0 but no data object (cannot prove the dry-run contract)' -Step $r8
        } else {
            $sentNow = ($d8.sent -eq $true)
            $dryRun = ($d8.dry_run -eq $true)
            if ($sentNow -or (-not $dryRun)) {
                Write-Host ''
                Write-Host '  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!' -ForegroundColor Red
                Write-Host '  [verify] DANGER: verify 意外触发了真实发送!' -ForegroundColor Red
                Write-Host ("  [verify] sent={0} dry_run={1} group={2}" -f $sentNow, $dryRun, $d8.group) -ForegroundColor Red
                Write-Host '  [verify] This acceptance script must NEVER send. Check that no' -ForegroundColor Red
                Write-Host '  [verify] --confirm argument was added to the group-send step.' -ForegroundColor Red
                Write-Host '  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!' -ForegroundColor Red
                Add-Row 'group-send (dry-run)' 'FAIL' $r8.DurationMs ("sent={0} dry_run={1} :: verify 意外触发了真实发送 (a write leaked through the dry-run guard)" -f $sentNow, $dryRun) -Step $r8
            } else {
                $problems8 = @()
                if (-not ($d8.editor_found -eq $true)) { $problems8 += 'editor_found=false' }
                if (-not ($d8.button_found -eq $true)) { $problems8 += 'button_found=false' }
                $problems8 = @($problems8 | Select-Object -Unique)
                if ($problems8.Count -gt 0) {
                    Add-Row 'group-send (dry-run)' 'FAIL' $r8.DurationMs ("dry_run=true but " + ($problems8 -join '; ')) -Step $r8
                } else {
                    Add-Row 'group-send (dry-run)' 'PASS' $r8.DurationMs ("dry_run=true sent=false editor_found=true button_found=true group={0} is_group={1} editor_empty={2} chars={3}" -f $d8.group, $d8.is_group, $d8.editor_empty, $d8.chars) -Step $r8
                    if ($r8.DurationMs -gt $slowestMs) { $slowestMs = $r8.DurationMs }
                }
            }
        }
    }
} catch {
    Write-Host "[verify] ERROR $($_.Exception.Message)" -ForegroundColor Red
    if ($null -ne $lockPath) { Exit-DyImLock $lockPath }
    [Console]::OutputEncoding = $previousConsoleEncoding
    [Environment]::SetEnvironmentVariable($script:DyImTimeoutEnvVar, $previousTimeout, 'Process')
    exit 2
}

Exit-DyImLock $lockPath
try { [Console]::OutputEncoding = $previousConsoleEncoding } catch { }
[Environment]::SetEnvironmentVariable($script:DyImTimeoutEnvVar, $previousTimeout, 'Process')

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
foreach ($row in $rows) { if ($row.Status -eq 'FAIL') { $failed++ } }
$passed = @($rows | Where-Object { $_.Status -eq 'PASS' }).Count
$skipped = @($rows | Where-Object { $_.Status -eq 'SKIP' }).Count

Write-DyImBanner 'summary'
Write-Host ("  {0,-24} {1,-6} {2,8}  {3,-3}  {4}" -f 'STEP', 'STATUS', 'TIME', 'RTY', 'DETAIL')
Write-Host ("  {0,-24} {1,-6} {2,8}  {3,-3}  {4}" -f ('-' * 24), ('-' * 6), ('-' * 8), '---', ('-' * 40))
foreach ($row in $rows) {
    $color = switch ($row.Status) { 'PASS' { 'Green' } 'FAIL' { 'Red' } default { 'Yellow' } }
    Write-Host ("  {0,-24} {1,-6} {2,7}ms  {3,-3}  {4}" -f $row.Name, $row.Status, $row.Ms, $row.Retried, $row.Display) -ForegroundColor $color
}
$retriedTotal = @($rows | Where-Object { $_.Retried -gt 0 }).Count
Write-Host ''
Write-Host ("  PASS={0}  SKIP={1}  FAIL={2}  slowest={3}ms  retried={4}  group=`"{5}`"" -f $passed, $skipped, $failed, $slowestMs, $retriedTotal, $Group)

if ($failed -gt 0) {
    Write-Host ''
    Write-Host '  Hints for FAIL:' -ForegroundColor Yellow
    Write-Host '   * First run is cold: the shared /chat tab has to load from scratch.' -ForegroundColor Yellow
    Write-Host '     Warm it once in the foreground, then re-run this script:' -ForegroundColor Yellow
    Write-Host '       opencli douyin inbox --window foreground' -ForegroundColor Yellow
    Write-Host "   * Raise the budget if the tab is alive but slow: -TimeoutSec 150" -ForegroundColor Yellow
    Write-Host '   * group-members prefers --window background (foreground steals focus' -ForegroundColor Yellow
    Write-Host '     and the member panel sometimes fails to render).' -ForegroundColor Yellow
    Write-Host '   * comments exit 66 = that video is gone/private: pass another -AwemeId.' -ForegroundColor Yellow
    Write-Host '   * group-send dry-run needs a reachable conversation: check -Group. It' -ForegroundColor Yellow
    Write-Host '     never types and never sends; use -SkipGroupSend to stay read-only.' -ForegroundColor Yellow
    Write-Host '   * Logged out? Re-login in the browser, then re-run.' -ForegroundColor Yellow
    if ($retriedTotal -gt 0) {
        Write-Host ''
        Write-Host "   * $retriedTotal step(s) still needed a retry: the extension bridge was flaky this run." -ForegroundColor Yellow
    }
    exit 1
}

Write-Host ''
Write-Host '  All checks passed.' -ForegroundColor Green
exit 0
