#Requires -Version 5.1
<#
.SYNOPSIS
    03 · 跑每天的摘要，存成 out\digest-YYYY-MM-DD.md 并打印路径

.DESCRIPTION
    调用仓库自带的 `tools\digest.mjs --out <路径>`：它会读未读会话、群公告、
    新评论（按 cid 去重，基线在 tools\.digest-state.json），返回 markdown。
    本脚本只负责「今天该存哪、目录在不在、有没有覆盖旧文件」这三件杂事。

.用法 / EXAMPLES
    pwsh -NoProfile -File examples\03-daily-digest.ps1
    pwsh -NoProfile -File examples\03-daily-digest.ps1 -OutDir D:\reports

.参数
    -OutDir  存到哪个目录（相对路径按仓库根解析），默认 <仓库>\out
             目录不存在会自动创建；当天文件已存在会被覆盖并提示

.依赖
    Node.js >= 18（跑 digest.mjs）、opencli（digest 内部会调 inbox / comments）
    PowerShell 5.1+

.退出码
    0  成功
    1  文件没生成 / digest 自身报错
    2  找不到 node
    *  其它 = digest.mjs 的退出码（inbox 失败时非 0；评论失败仍是 0）

.注意
    digest 自带 180s 预算，最慢约 2~3 分钟（首次没基线时更慢）。
    摘要文件是 UTF-8（无 BOM），VS Code / GitHub 都能直接看。
#>
[CmdletBinding()]
param(
    [string]$OutDir
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$digestPath = Join-Path $repoRoot 'tools\digest.mjs'

# ---------------------------------------------------------------- 1. 前置检查
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host '找不到 node。装 Node.js >= 18（https://nodejs.org）后重跑。' -ForegroundColor Red
    exit 2
}
if (-not (Test-Path -LiteralPath $digestPath)) {
    Write-Host "找不到摘要脚本：$digestPath（是不是没在仓库根目录里跑？）" -ForegroundColor Red
    exit 1
}

# ---------------------------------------------------------------- 2. 准备目录
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $repoRoot 'out'
} elseif (-not [System.IO.Path]::IsPathRooted($OutDir)) {
    $OutDir = Join-Path $repoRoot $OutDir
}
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
if (-not (Test-Path -LiteralPath $OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    Write-Host "已创建目录：$OutDir" -ForegroundColor DarkGray
}

$today = Get-Date -Format 'yyyy-MM-dd'
$outPath = Join-Path $OutDir "digest-$today.md"
if (Test-Path -LiteralPath $outPath) {
    Write-Host "今天的摘要已存在，将覆盖：$outPath" -ForegroundColor Yellow
}

# ---------------------------------------------------------------- 3. 跑 digest
Write-Host "正在生成摘要（最多约 3 分钟）……" -ForegroundColor DarkGray
& node $digestPath --out $outPath
$code = $LASTEXITCODE

if ($code -ne 0) {
    Write-Host "digest 失败（exit $code）：看上面 stderr 的原因；摘要文件可能没写出。" -ForegroundColor Red
    exit $code
}
if (-not (Test-Path -LiteralPath $outPath)) {
    Write-Host "digest 返回 0，但 $outPath 不存在：检查 --out 参数或磁盘权限。" -ForegroundColor Red
    exit 1
}

# ---------------------------------------------------------------- 4. 汇报
$size = (Get-Item -LiteralPath $outPath).Length
$sections = (Select-String -LiteralPath $outPath -Pattern '^## ' -AllMatches).Count
Write-Host ''
Write-Host "摘要已写入 $outPath（$size 字节，$sections 个段落）"
