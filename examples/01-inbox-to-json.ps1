#Requires -Version 5.1
<#
.SYNOPSIS
    01 · 把会话列表导出成 JSON，并按未读数打印前 5

.DESCRIPTION
    跑一次只读的 `opencli douyin inbox -f json`，把会话列表原样写成 JSON 文件，
    再按 unread 从大到小打印前 5 条。不会发消息，最多把点开的会话标成已读
    （inbox 只读列表，通常不改变已读状态）。

.用法 / EXAMPLES
    pwsh -NoProfile -File examples\01-inbox-to-json.ps1
    pwsh -NoProfile -File examples\01-inbox-to-json.ps1 -Limit 100
    pwsh -NoProfile -File examples\01-inbox-to-json.ps1 -OutFile out\我的会话.json

.参数
    -Limit    最多取多少个会话（opencli 允许 1~100，默认 20）
    -OutFile  导出的 JSON 路径（相对路径按仓库根解析）；
              不给则默认 <仓库>\out\inbox-<时间戳>.json

.依赖
    opencli（已 brew/npm 安装并登录 www.douyin.com）
    PowerShell 7（pwsh）或 Windows PowerShell 5.1，不需要 Node

.退出码
    0  成功
    2  找不到 opencli / 参数非法
    *  其它 = opencli 自己的退出码（66 空结果 / 75 超时 / 77 未登录，见 docs\USAGE.md）
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 100)]
    [int]$Limit = 20,

    [string]$OutFile
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

# ---------------------------------------------------------------- 1. 跑命令
if (-not (Get-Command opencli -ErrorAction SilentlyContinue)) {
    Write-Host '找不到 opencli。先装：npm install -g @jackwener/opencli，再跑 pwsh scripts\install.ps1' -ForegroundColor Red
    exit 2
}

# opencli 会在 stderr 打升级提示，这里单独收走，失败时再回显，成功时保持输出干净。
$errFile = [System.IO.Path]::GetTempFileName()
try {
    $lines = & opencli douyin inbox --limit $Limit -f json 2>$errFile
    $code = $LASTEXITCODE
    $errText = Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue
} finally {
    Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
}

if ($code -ne 0) {
    Write-Host "opencli 失败（exit $code）：opencli douyin inbox --limit $Limit -f json" -ForegroundColor Red
    if ($errText) { Write-Host $errText.Trim() -ForegroundColor DarkGray }
    switch ($code) {
        66 { Write-Host '提示：空结果。先不加参数跑 `opencli douyin inbox` 确认会话名。' }
        75 { Write-Host '提示：超时（共用暖标签被节流）。先跑 `opencli douyin inbox --window foreground` 把标签拉前台。' }
        77 { Write-Host '提示：未登录。在 Chrome 打开 https://www.douyin.com/chat 登录后重跑。' }
    }
    exit $code
}

# ---------------------------------------------------------------- 2. 取 JSON 行
# opencli 前后可能混入提示/警告等杂行：只认第一条以 {"ok" 开头的行。
$jsonLine = $null
foreach ($line in @($lines)) {
    $text = "$line".Trim()
    if (-not $text.StartsWith('{"ok"')) { continue }
    $jsonLine = $text
    break
}
if (-not $jsonLine) {
    Write-Host '没能从输出里找到 JSON 行（应以 {"ok" 开头）。原始输出前 5 行：' -ForegroundColor Red
    @($lines) | Select-Object -First 5 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
    exit 1
}

try {
    $payload = $jsonLine | ConvertFrom-Json -ErrorAction Stop
} catch {
    Write-Host "JSON 解析失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
if (-not $payload.ok) {
    Write-Host "opencli 返回 ok=false：$($jsonLine)" -ForegroundColor Red
    exit 1
}

$sessions = if ($null -eq $payload.data) { @() } else { @($payload.data) }
$count = $sessions.Count
if ($count -eq 0) {
    Write-Host '这次没读到会话（空列表）。先确认 douyin.com/chat 已登录。' -ForegroundColor Yellow
    exit 0
}

# ---------------------------------------------------------------- 3. 写 JSON
if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile = Join-Path (Join-Path $repoRoot 'out') ("inbox-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
} elseif (-not [System.IO.Path]::IsPathRooted($OutFile)) {
    $OutFile = Join-Path $repoRoot $OutFile
}
$OutFile = [System.IO.Path]::GetFullPath($OutFile)

$outDir = Split-Path -Parent $OutFile
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

# -InputObject @($sessions) 保证只有 1 条时也写成数组，不会变对象。
$json = ConvertTo-Json -InputObject @($sessions) -Depth 6
[System.IO.File]::WriteAllText($OutFile, $json + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))

# ---------------------------------------------------------------- 4. 打印前 5
Write-Host ''
Write-Host "按未读数排序（前 5，共 $count 个会话）："
$top = $sessions |
    Sort-Object -Property @{ Expression = { [int]$_.unread }; Descending = $true },
                          @{ Expression = { [int]$_.index }; Descending = $false } |
    Select-Object -First 5
foreach ($item in $top) {
    Write-Host ('  #{0,-3} unread={1,-4} {2,-7} {3}' -f $item.index, $item.unread, $item.type, $item.name)
}

Write-Host ''
Write-Host "导出了 $count 个会话到 $OutFile"
