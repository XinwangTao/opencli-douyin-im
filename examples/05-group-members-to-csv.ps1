#Requires -Version 5.1
<#
.SYNOPSIS
    05 · 把群成员导出成 CSV（index,name,role,user_id，带 BOM）

.DESCRIPTION
    跑只读的 `opencli douyin group-members <群名> --limit <N> -f json`，
    写成 Excel 能直接打开的 CSV。群成员是按角色分组取的，大群可能拿不全——
    看 truncated：true 就是没取全，调大 -Limit（上限 500）或重跑。

.用法 / EXAMPLES
    pwsh -NoProfile -File examples\05-group-members-to-csv.ps1 -Group <你的群名>
    pwsh -NoProfile -File examples\05-group-members-to-csv.ps1 -Group <你的群名> -Limit 500
    pwsh -NoProfile -File examples\05-group-members-to-csv.ps1 -Group <你的群名> -OutFile out\members.csv

.参数
    -Group    【必填】群名，和 `opencli douyin inbox` 里显示的一致（可给子串）
    -Limit     最多取多少个成员（1~500，默认 500）；群成员默认 50 往往拿不全
    -OutFile   CSV 路径（相对路径按仓库根解析）；默认 <仓库>\out\members-<时间戳>.csv

.依赖
    opencli（已登录 www.douyin.com），PowerShell 5.1+，不需要 Node

.退出码
    0  成功
    2  找不到 opencli / 参数非法 / 这个名字是 1:1 私信而不是群
    *  其它 = opencli 自己的退出码（66 没匹配到群 / 面板没渲染 / 75 超时 / 77 未登录）

.注意
    这个 CSV 含真实昵称和 uid，默认写到 .gitignore 的 out\ 里，别提交。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, HelpMessage = '群名，和 opencli douyin inbox 里显示的一致，例如 示例群')]
    [string]$Group,

    [ValidateRange(1, 500)]
    [int]$Limit = 500,

    [string]$OutFile
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($Group)) {
    Write-Host '-Group 不能为空：传群名（不是群 ID）。' -ForegroundColor Red
    exit 2
}
$Group = $Group.Trim()

# ---------------------------------------------------------------- 1. 跑命令
if (-not (Get-Command opencli -ErrorAction SilentlyContinue)) {
    Write-Host '找不到 opencli。先装：npm install -g @jackwener/opencli，再跑 pwsh scripts\install.ps1' -ForegroundColor Red
    exit 2
}

$errFile = [System.IO.Path]::GetTempFileName()
try {
    $lines = & opencli douyin group-members $Group --limit $Limit -f json 2>$errFile
    $code = $LASTEXITCODE
    $errText = Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue
} finally {
    Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
}

if ($code -ne 0) {
    Write-Host "opencli 失败（exit $code）：opencli douyin group-members $Group --limit $Limit -f json" -ForegroundColor Red
    if ($errText) { Write-Host $errText.Trim() -ForegroundColor DarkGray }
    switch ($code) {
        2 { Write-Host '提示：目标不是群聊（1:1 私信没有成员面板），换成群名或改用 messages。' }
        66 { Write-Host '提示：没匹配到群，或群成员面板没渲染。先跑 `opencli douyin inbox` 抄准确群名；面板问题重跑一次。' }
        75 { Write-Host '提示：超时。先跑 `opencli douyin inbox --window foreground` 把暖标签拉前台。' }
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

$members = if ($null -eq $payload.data) { @() } else { @($payload.data) }

# ---------------------------------------------------------------- 3. 手写 CSV
# RFC4180：只有含 `,` `"` 或换行的字段才加引号，内部 `"` 翻倍（昵称里有逗号/引号也安全）。
function ConvertTo-CsvField([object]$Value) {
    if ($null -eq $Value) { return '' }
    $text = [string]$Value
    if ($text -match '[",\r\n]') {
        return '"' + $text.Replace('"', '""') + '"'
    }
    return $text
}

$columns = @('index', 'name', 'role', 'user_id')
$rows = New-Object System.Collections.Generic.List[string]
$rows.Add($columns -join ',')
foreach ($member in $members) {
    $fields = foreach ($column in $columns) { ConvertTo-CsvField $member.$column }
    $rows.Add(@($fields) -join ',')
}
$csv = ($rows -join "`r`n") + "`r`n"

# ---------------------------------------------------------------- 4. 写文件
if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile = Join-Path (Join-Path $repoRoot 'out') ("members-{0}.csv" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
} elseif (-not [System.IO.Path]::IsPathRooted($OutFile)) {
    $OutFile = Join-Path $repoRoot $OutFile
}
$OutFile = [System.IO.Path]::GetFullPath($OutFile)
$outDir = Split-Path -Parent $OutFile
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText($OutFile, $csv, $utf8Bom)

# ---------------------------------------------------------------- 5. 汇报
$count = $members.Count
$total = if ($count -gt 0) { [int]($members[0].total) } else { 0 }
$truncated = $count -gt 0 -and $members[0].truncated -eq $true

Write-Host "导出了 $count 个成员到 $OutFile"
if ($truncated) {
    $shownTotal = if ($total -gt 0) { "（群成员共 $total 人）" } else { '' }
    Write-Host "注意：truncated=true，这次没取全$shownTotal。调大 --limit（脚本参数 -Limit，上限 500）或重跑一次。" -ForegroundColor Yellow
}
