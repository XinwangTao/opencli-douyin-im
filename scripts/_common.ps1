# _common.ps1 - shared helpers for the opencli-douyin-im scripts.
#
# Dot-source it from every script:  . "$PSScriptRoot\_common.ps1"
# Compatible with Windows PowerShell 5.1 and PowerShell 7+.
#
# Single source of truth for:
#   * the list of adapter files this repo owns (never widened at runtime),
#   * the shared mutex lock path ($env:USERPROFILE\.opencli\dy-im.lock),
#   * native command capture (stdout/stderr/exit code/timing),
#   * parsing opencli's JSON envelope and its `adapter check` report.

$script:DyImScriptDir = $PSScriptRoot

# Only these files belong to this repo. `hotlist.js`, `detail.js`, ... are the
# user's own local overrides and must never be copied over or deleted.
$script:DyImAdapterFiles = @(
    'im.js',
    'inbox.js',
    'messages.js',
    'group-announcements.js',
    'group-members.js',
    'comments.js',
    'group-send.js'
)

# The six adapters that register a CLI command (im.js is a shared helper only).
$script:DyImBrowserCommands = @(
    'inbox',
    'messages',
    'group-announcements',
    'group-members',
    'comments',
    'group-send'
)

$script:DyImTimeoutEnvVar = 'OPENCLI_BROWSER_COMMAND_TIMEOUT'

function Get-DyImRepoRoot {
    Split-Path -Parent $script:DyImScriptDir
}

function Get-DyImSrcDir {
    Join-Path (Get-DyImRepoRoot) (Join-Path 'src' 'douyin')
}

function Get-DyImDefaultTarget {
    Join-Path $env:USERPROFILE (Join-Path '.opencli' (Join-Path 'clis' 'douyin'))
}

function Get-DyImLockPath {
    Join-Path $env:USERPROFILE (Join-Path '.opencli' 'dy-im.lock')
}

function Get-DyImAdapterFiles {
    $script:DyImAdapterFiles
}

function Write-DyImBanner {
    param([Parameter(Mandatory)][string]$Title)
    Write-Host ''
    Write-Host "== $Title =="
}

function Format-DyImBytes {
    param([long]$Bytes)
    if ($Bytes -lt 1024) { return "$Bytes B" }
    if ($Bytes -lt 1048576) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return ('{0:N1} MB' -f ($Bytes / 1MB))
}

function Get-DyImFileHash {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Get-DyImFileStats {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    $item = Get-Item -LiteralPath $Path
    $lines = -1
    try {
        $lines = [System.IO.File]::ReadAllLines($item.FullName, [System.Text.Encoding]::UTF8).Length
    } catch {
        $lines = -1
    }
    [pscustomobject]@{
        Path  = $item.FullName
        Bytes = [long]$item.Length
        Lines = $lines
    }
}

function Format-DyImStats {
    param($Stats)
    if ($null -eq $Stats) { return '<missing>' }
    "$(Format-DyImBytes $Stats.Bytes) / $($Stats.Lines) lines"
}

# ---------------------------------------------------------------------------
# Shared mutex: a directory at %USERPROFILE%\.opencli\dy-im.lock
# Every script that touches the shared browser tab uses this exact path.
# ---------------------------------------------------------------------------
function Enter-DyImLock {
    param(
        [int]$TimeoutSec = 180,
        [int]$StaleMinutes = 5,
        [int]$PollMs = 1500
    )
    $lockPath = Get-DyImLockPath
    $parent = Split-Path -Parent $lockPath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ($true) {
        if (Test-Path -LiteralPath $lockPath) {
            $age = (Get-Date) - (Get-Item -LiteralPath $lockPath).LastWriteTime
            if ($age.TotalMinutes -gt $StaleMinutes) {
                Write-Host "[lock] stale lock ($([int]$age.TotalMinutes) min old) -> removing $lockPath" -ForegroundColor Yellow
                Remove-Item -LiteralPath $lockPath -Recurse -Force -ErrorAction SilentlyContinue
                continue
            }
        } else {
            try {
                New-Item -ItemType Directory -Path $lockPath -ErrorAction Stop | Out-Null
                $info = @(
                    "pid=$PID"
                    "user=$env:USERNAME"
                    "host=$env:COMPUTERNAME"
                    "since=$(Get-Date -Format o)"
                ) -join "`n"
                Set-Content -LiteralPath (Join-Path $lockPath 'owner.txt') -Value $info -Encoding UTF8 -ErrorAction SilentlyContinue
                Write-Host "[lock] acquired $lockPath"
                return $lockPath
            } catch {
                # Lost the create race; fall through and poll.
            }
        }
        if ((Get-Date) -ge $deadline) {
            throw "Could not acquire the shared Douyin-IM lock within ${TimeoutSec}s: $lockPath`nAnother verify/sync-back run is probably still using the shared browser tab. Wait for it to finish, or delete that directory if you are sure it is stale (a lock older than $StaleMinutes min is removed automatically)."
        }
        Start-Sleep -Milliseconds $PollMs
    }
}

function Exit-DyImLock {
    param([string]$LockPath)
    if (-not $LockPath) { return }
    if (-not (Test-Path -LiteralPath $LockPath)) { return }
    Remove-Item -LiteralPath $LockPath -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $LockPath) {
        Write-Host "[lock] WARNING could not remove $LockPath" -ForegroundColor Yellow
    } else {
        Write-Host "[lock] released"
    }
}

# ---------------------------------------------------------------------------
# Native command capture (no shell interpolation surprises, no browser side
# effects by itself - it merely runs whatever argv it is given).
# ---------------------------------------------------------------------------
function Resolve-DyImOpencli {
    $cmd = Get-Command -Name 'opencli' -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "opencli not found on PATH. Install it first: npm install -g @jackwener/opencli"
    }
    if ($cmd.Path) { return $cmd.Path }
    if ($cmd.Source) { return $cmd.Source }
    return $cmd.Name
}

function Invoke-DyImNative {
    param(
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$Arguments = @()
    )
    $outFile = [System.IO.Path]::GetTempFileName()
    $errFile = [System.IO.Path]::GetTempFileName()
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $exitCode = 127
    $stdout = ''
    $stderr = ''
    try {
        $global:LASTEXITCODE = 0
        & $Exe @Arguments 1> $outFile 2> $errFile
        $exitCode = $LASTEXITCODE
    } catch {
        $stderr = "failed to start '$Exe': $($_.Exception.Message)"
        $exitCode = 127
    } finally {
        $stopwatch.Stop()
        if (Test-Path -LiteralPath $outFile) { $stdout = [System.IO.File]::ReadAllText($outFile) }
        if (Test-Path -LiteralPath $errFile) { $stderr = [System.IO.File]::ReadAllText($errFile) }
        Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }
    [pscustomobject]@{
        Command    = ((@($Exe) + $Arguments) -join ' ')
        ExitCode   = $exitCode
        Stdout     = $stdout
        Stderr     = $stderr
        DurationMs = [int]$stopwatch.ElapsedMilliseconds
    }
}

# opencli prints one JSON envelope per invocation: {"ok":true,"data":...}
# (or {"ok":false,"error":{...}}). stderr carries update notices only.
function ConvertFrom-DyImEnvelope {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    $lines = @($Text -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 })
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        $candidate = $lines[$i].Trim()
        if ($candidate.StartsWith('{') -or $candidate.StartsWith('[')) {
            try { return ($candidate | ConvertFrom-Json) } catch { }
        }
    }
    return $null
}

function Get-DyImRows {
    param($Envelope)
    if ($null -eq $Envelope) { return @() }
    $names = @($Envelope.PSObject.Properties.Name)
    if ($names -contains 'data') {
        if ($null -eq $Envelope.data) { return @() }
        return @($Envelope.data)
    }
    # A failure envelope carries no rows; never let the envelope itself pose as one.
    if ($names -contains 'error') { return @() }
    if (($names -contains 'ok') -and (-not [bool]$Envelope.ok)) { return @() }
    return @($Envelope)
}

function Get-DyImEnvelopeError {
    param($Envelope)
    if ($null -eq $Envelope) { return $null }
    $names = @($Envelope.PSObject.Properties.Name)
    if (($names -contains 'error') -and $Envelope.error) {
        $msg = $Envelope.error.message
        if ([string]::IsNullOrWhiteSpace($msg)) { return 'unknown error' }
        return [string]$msg
    }
    return $null
}

function Get-DyImFailureDetail {
    param($Result, $Envelope)
    $msg = Get-DyImEnvelopeError $Envelope
    if ($msg) { return $msg }
    $err = ''
    if ($Result -and $Result.Stderr) {
        $err = ($Result.Stderr -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 } | Select-Object -First 2) -join ' | '
    }
    if ([string]::IsNullOrWhiteSpace($err)) { $err = 'no stderr' }
    return $err
}

function ConvertTo-DyImInt {
    param($Value, [int]$Default = 0)
    if ($null -eq $Value) { return $Default }
    $n = 0
    if ([int]::TryParse([string]$Value, [ref]$n)) { return $n }
    return $Default
}

function Test-DyImHasField {
    param($Row, [Parameter(Mandatory)][string]$Name)
    if ($null -eq $Row) { return $false }
    @($Row.PSObject.Properties.Name) -contains $Name
}

# ---------------------------------------------------------------------------
# Static `opencli adapter check douyin/<command>` - never opens a browser.
# ---------------------------------------------------------------------------
function Invoke-DyImAdapterCheck {
    param(
        [Parameter(Mandatory)][string]$Opencli,
        [string[]]$Commands = @()
    )
    if (-not $Commands -or $Commands.Count -eq 0) { $Commands = $script:DyImBrowserCommands }
    $results = @()
    foreach ($name in $Commands) {
        $raw = Invoke-DyImNative -Exe $Opencli -Arguments @('adapter', 'check', "douyin/$name")
        $envelope = ConvertFrom-DyImEnvelope $raw.Stdout
        $errors = @()
        $warnings = @()
        $ok = $false
        if ($null -eq $envelope) {
            $errors = @("unparsable adapter check output: $($raw.Stdout.Trim())")
        } elseif (-not (@($envelope.PSObject.Properties.Name) -contains 'data') -or $null -eq $envelope.data) {
            $errors = @("adapter check returned no data: $(Get-DyImFailureDetail $raw $envelope)")
        } else {
            $data = $envelope.data
            $errorCount = ConvertTo-DyImInt $data.errors 0
            $warningCount = ConvertTo-DyImInt $data.warnings 0
            foreach ($item in @($data.results)) {
                foreach ($e in @($item.errors)) { if ($e) { $errors += [string]$e } }
                foreach ($w in @($item.warnings)) { if ($w) { $warnings += [string]$w } }
            }
            if ($errorCount -gt 0 -and $errors.Count -eq 0) { $errors += "$errorCount error(s) reported without detail" }
            $ok = ($errorCount -eq 0) -and ($errors.Count -eq 0)
            if ($warningCount -gt 0 -and $warnings.Count -eq 0) { $warnings += "$warningCount warning(s) reported without detail" }
        }
        $results += [pscustomobject]@{
            Command  = $name
            ExitCode = $raw.ExitCode
            Ok       = ($ok -and $raw.ExitCode -eq 0)
            Errors   = $errors
            Warnings = $warnings
        }
    }
    return $results
}

function Write-DyImAdapterCheckReport {
    param($Results)
    $bad = 0
    foreach ($r in $Results) {
        if ($r.Ok) {
            Write-Host ("  [ok]   douyin/{0}  errors=0 warnings={1}" -f $r.Command, $r.Warnings.Count) -ForegroundColor Green
        } else {
            $bad++
            Write-Host ("  [FAIL] douyin/{0}  exit={1}" -f $r.Command, $r.ExitCode) -ForegroundColor Red
            foreach ($e in $r.Errors) { Write-Host "         error: $e" -ForegroundColor Red }
        }
        foreach ($w in $r.Warnings) { Write-Host "         warning: $w" -ForegroundColor Yellow }
    }
    return $bad
}
