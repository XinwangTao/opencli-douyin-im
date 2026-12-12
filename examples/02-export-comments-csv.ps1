#Requires -Version 5.1
<#
.SYNOPSIS
    02 · 把某个视频的评论导出成 CSV（UTF-8 BOM，Excel 直接打开）

.DESCRIPTION
    跑只读的 `opencli douyin comments <视频ID> --all -f json`，翻到这个视频
    的全部一级评论，再自己按 RFC4180 转义写成 CSV：
    字段含逗号 / 引号 / 换行都安全，BOM 保证 Excel 按 UTF-8 解码、中文不乱码。
    CSV 转义是手写的（40 行），不依赖 tools\archive.mjs，方便直接改列。

.用法 / EXAMPLES
    pwsh -NoProfile -File examples\02-export-comments-csv.ps1 -AwemeId <视频ID>
    pwsh -NoProfile -File examples\02-export-comments-csv.ps1 -AwemeId <视频ID> -OutFile out\c.csv

.参数
    -AwemeId  【必填】视频 ID（纯数字）或作品链接、短链；示例不预置任何真实 ID
    -OutFile  CSV 路径（相对路径按仓库根解析）；默认 <仓库>\out\comments-<ID>-<时间戳>.csv

.依赖
    opencli（已登录 www.douyin.com），PowerShell 5.1+，不需要 Node

.退出码
    0  成功（包括「这个视频没有评论」→ 只写表头）
    2  找不到 opencli / 缺 -AwemeId
    *  其它 = opencli 自己的退出码（66 视频不存在或读失败 / 75 超时 / 77 未登录）

.注意
    --all 要翻完整页，热门视频（几百上千条）可能要几十秒到几分钟；命令内部
    有自己的预算，被截断时 has_more=true，本脚本会提示「没取全」。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, HelpMessage = '视频 ID 或作品链接，例如 7000000000000000001')]
    [string]$AwemeId,

    [string]$OutFile
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($AwemeId)) {
    Write-Host '-AwemeId 不能为空：传视频 ID 或作品链接。' -ForegroundColor Red
    exit 2
}
$AwemeId = $AwemeId.Trim()

# ---------------------------------------------------------------- 1. 跑命令
if (-not (Get-Command opencli -ErrorAction SilentlyContinue)) {
    Write-Host '找不到 opencli。先装：npm install -g @jackwener/opencli，再跑 pwsh scripts\install.ps1' -ForegroundColor Red
    exit 2
}

Write-Host "正在翻 $AwemeId 的评论（--all，热门视频要等一会儿）……" -ForegroundColor DarkGray
$errFile = [System.IO.Path]::GetTempFileName()
try {
    $lines = & opencli douyin comments $AwemeId --all -f json 2>$errFile
    $code = $LASTEXITCODE
    $errText = Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue
} finally {
    Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
}

if ($code -ne 0) {
    Write-Host "opencli 失败（exit $code）：opencli douyin comments $AwemeId --all -f json" -ForegroundColor Red
    if ($errText) { Write-Host $errText.Trim() -ForegroundColor DarkGray }
    switch ($code) {
        66 { Write-Host '提示：视频不存在 / 读失败。确认 ID 或链接；（视频存在但没有评论时是 exit 0 + 空列表，不会走到这里。）' }
        75 { Write-Host '提示：超时。先跑 `opencli douyin inbox --window foreground` 把暖标签拉前台，再重试。' }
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

$comments = if ($null -eq $payload.data) { @() } else { @($payload.data) }

# ---------------------------------------------------------------- 3. 手写 CSV
# RFC4180：只有含 `,` `"` 或换行（CR/LF）的字段才加双引号，内部 `"` 翻倍。
# 不做 trim / 不做 oneLine：导出的是数据，正文里的换行要原样保留。
function ConvertTo-CsvField([object]$Value) {
    if ($null -eq $Value) { return '' }
    $text = [string]$Value
    if ($text -match '[",\r\n]') {
        return '"' + $text.Replace('"', '""') + '"'
    }
    return $text
}

$columns = @('cid', 'user', 'text', 'time', 'ip', 'likes')
$rows = New-Object System.Collections.Generic.List[string]
$rows.Add($columns -join ',')
foreach ($comment in $comments) {
    $fields = foreach ($column in $columns) { ConvertTo-CsvField $comment.$column }
    $rows.Add(@($fields) -join ',')
}
# BOM 只在最开头加一次；空结果也写表头，Excel 拿到空表而不是一句中文提示。
$csv = ($rows -join "`r`n") + "`r`n"

# ---------------------------------------------------------------- 4. 写文件
if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $safeId = ($AwemeId -replace '[^\w.-]', '_')
    $OutFile = Join-Path (Join-Path $repoRoot 'out') ("comments-{0}-{1}.csv" -f $safeId, (Get-Date -Format 'yyyyMMdd-HHmmss'))
} elseif (-not [System.IO.Path]::IsPathRooted($OutFile)) {
    $OutFile = Join-Path $repoRoot $OutFile
}
$OutFile = [System.IO.Path]::GetFullPath($OutFile)
$outDir = Split-Path -Parent $OutFile
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

# $true = 带 BOM；少了它 Excel 会按本地 ANSI 解码，中文全乱。
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText($OutFile, $csv, $utf8Bom)

# ---------------------------------------------------------------- 5. 汇报
$count = $comments.Count
$total = if ($count -gt 0) { $comments[0].total } else { 0 }
if ($count -eq 0) {
    Write-Host '这个视频没有一级评论（或已被清空）：已写出只有表头的 CSV。' -ForegroundColor Yellow
} else {
    Write-Host "导出了 $count 条一级评论到 $OutFile（平台显示评论总数 $total，含子回复）"
}
if ($count -gt 0 -and $comments[0].has_more -eq $true) {
    Write-Host '注意：has_more=true，这次没取全（被限流或翻页预算截断），CSV 里不是全部评论。' -ForegroundColor Yellow
}
