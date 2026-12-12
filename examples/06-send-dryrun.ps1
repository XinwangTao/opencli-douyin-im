#Requires -Version 5.1
<#
.SYNOPSIS
    06 · 「安全发送」演示：先 dry-run，再要你亲手打两个字，才可能真发

.DESCRIPTION
    这是六个示例里唯一会写数据的脚本。流程刻意做了三层刹车：
      1. 先跑 `opencli douyin group-send` 的 dry-run（不带 --confirm）：
         只检查群、输入框、发送键，**不输入、不发送**；
      2. 把「发什么、发到哪个群、多少字」原样打给你看；
      3. 只有你完整输入「发送」两个字，才会追加 `--confirm true` 真发。
         直接回车 / 输入 n / Ctrl+C 都等于取消，什么都发不出去。

.用法 / EXAMPLES
    # 只看 dry-run：列群、检查输入框和发送键（安全，不发）
    pwsh -NoProfile -File examples\06-send-dryrun.ps1 -Group <你的群名> -Text "今晚 8 点开会" -DryRunOnly

    # 完整流程：dry-run → 人工确认 → 才会真发
    pwsh -NoProfile -File examples\06-send-dryrun.ps1 -Group <你的群名> -Text "今晚 8 点开会"

.参数
    -Group       【必填】群名（必须真的是群；1:1 私信不能群发）
    -Text        【必填】要发的文本，1~500 字符
    -DryRunOnly  只做 dry-run 就退出，永不发送（CI / 教学演示用这个最稳）

.依赖
    opencli（已登录 www.douyin.com），PowerShell 5.1+，不需要 Node

.退出码
    0  成功（真发成功，或 dry-run 完成，或用户取消）
    1  opencli 返回 ok=false / 没确认发出 / 输出解析失败
    2  找不到 opencli / 参数非法

.注意
    group-send 没有撤回。写脚本批量发的时候不要照抄本文件的「自动确认」路径——
    那个 if 分支就是给人踩刹车的。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, HelpMessage = '群名，和 opencli douyin inbox 里显示的一致')]
    [string]$Group,

    [Parameter(Mandatory = $true, HelpMessage = '要发的文本（1~500 字符），含空格时用引号包起来')]
    [string]$Text,

    [switch]$DryRunOnly
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($Group)) {
    Write-Host '-Group 不能为空：传群名。' -ForegroundColor Red
    exit 2
}
if ([string]::IsNullOrWhiteSpace($Text)) {
    Write-Host '-Text 不能为空：要发什么就写什么。' -ForegroundColor Red
    exit 2
}
if ($Text.Length -gt 500) {
    Write-Host "文本 $($Text.Length) 字符，超过 opencli 的 500 字符上限，先拆短。" -ForegroundColor Red
    exit 2
}
if (-not (Get-Command opencli -ErrorAction SilentlyContinue)) {
    Write-Host '找不到 opencli。先装：npm install -g @jackwener/opencli，再跑 pwsh scripts\install.ps1' -ForegroundColor Red
    exit 2
}

$Group = $Group.Trim()

# 同一个「收 stderr → 只认 {"ok" 行」的解析，dry-run 和真发各用一次。
function Invoke-GroupSend {
    param(
        [string[]]$ExtraArgs,
        [string]$Label
    )

    $errFile = [System.IO.Path]::GetTempFileName()
    try {
        $lines = & opencli douyin group-send $Group $Text @ExtraArgs -f json 2>$errFile
        $code = $LASTEXITCODE
        $errText = Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue
    } finally {
        Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
    }

    if ($code -ne 0) {
        Write-Host "$Label 失败（exit $code）：opencli douyin group-send … $($ExtraArgs -join ' ')" -ForegroundColor Red
        if ($errText) { Write-Host $errText.Trim() -ForegroundColor DarkGray }
        switch ($code) {
            2 { Write-Host '提示：群名没匹配上 / 目标不是群 / 文本非法。先跑 `opencli douyin inbox` 抄准确群名。' }
            66 { Write-Host '提示：没找到会话或输入框没渲染，重跑一次；仍失败看 docs\USAGE.md 故障排查。' }
            75 { Write-Host '提示：超时。先跑 `opencli douyin inbox --window foreground` 把暖标签拉前台。' }
            77 { Write-Host '提示：未登录。在 Chrome 打开 https://www.douyin.com/chat 登录后重跑。' }
        }
        exit $code
    }

    # opencli 前后可能混入提示/警告等杂行：只认第一条以 {"ok" 开头的行。
    $jsonLine = $null
    foreach ($line in @($lines)) {
        $text = "$line".Trim()
        if (-not $text.StartsWith('{"ok"')) { continue }
        $jsonLine = $text
        break
    }
    if (-not $jsonLine) {
        Write-Host "$Label 的输出里没有 JSON 行（应以 {`"ok`" 开头）。前 5 行：" -ForegroundColor Red
        @($lines) | Select-Object -First 5 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
        exit 1
    }
    try {
        $payload = $jsonLine | ConvertFrom-Json -ErrorAction Stop
    } catch {
        Write-Host "$Label 的 JSON 解析失败：$($_.Exception.Message)" -ForegroundColor Red
        exit 1
    }
    if (-not $payload.ok) {
        Write-Host "$Label 返回 ok=false：$jsonLine" -ForegroundColor Red
        exit 1
    }
    return $payload.data
}

# ---------------------------------------------------------------- 1. dry-run（只读）
Write-Host '第 1 步：dry-run（不输入、不发送，只检查群和输入框）……' -ForegroundColor DarkGray
$dry = Invoke-GroupSend -ExtraArgs @() -Label 'dry-run'

if ($dry.dry_run -ne $true) {
    Write-Host "opencli 这次没有按 dry-run 返回（dry_run=$($dry.dry_run)）。为安全起见停止，不再尝试发送。" -ForegroundColor Red
    exit 1
}

$preview = if ([string]::IsNullOrEmpty([string]$dry.will_send)) { $Text } else { [string]$dry.will_send }
$preview = $preview -replace '\r?\n', ' / '
if ($preview.Length -gt 120) { $preview = $preview.Substring(0, 120) + '…' }
Write-Host ''
Write-Host '即将发送的内容：'
Write-Host "  目标群   ：$($dry.group)"
Write-Host "  是群聊   ：$(if ($dry.is_group -eq $true) { '是' } else { '否（1:1 私信不能这样群发）' })"
Write-Host "  文本     ：$preview"
Write-Host "  字符数   ：$($dry.chars)"
Write-Host "  输入框   ：found=$($dry.editor_found) empty=$($dry.editor_empty)"
Write-Host "  发送键   ：found=$($dry.button_found) enabled=$($dry.button_enabled)（dry-run 不输入文本，enabled=false 是正常的）"
Write-Host "  本次状态 ：dry_run=$($dry.dry_run) · 没有发送（sent / message_id 只有真发成功才返回）"
if ($null -ne $dry.elapsed_ms -and "$($dry.elapsed_ms)" -ne '') {
    Write-Host "  耗时     ：$($dry.elapsed_ms) ms"
}

if ($dry.is_group -ne $true) {
    Write-Host '目标不是群聊，group-send 发不出去，先换成群名。' -ForegroundColor Red
    exit 2
}
if ($dry.editor_found -ne $true -or $dry.button_found -ne $true) {
    Write-Host '输入框或发送键没找到（会话可能没加载完）。先手工点开这个群，再重跑。' -ForegroundColor Red
    exit 1
}

if ($DryRunOnly) {
    Write-Host ''
    Write-Host '只做了 dry-run（-DryRunOnly），什么都没发。' -ForegroundColor Green
    exit 0
}

# ---------------------------------------------------------------- 2. 人工确认（第二层刹车）
Write-Host ''
Write-Host '==============================================================' -ForegroundColor Red
Write-Host '  警告：下一步会真的把上面这段文本发出去，发出去不能撤回。' -ForegroundColor Red
Write-Host '==============================================================' -ForegroundColor Red
Write-Host '确认发送：完整输入「发送」两个字再回车。'
Write-Host '不想发：直接回车 / 输入 n / 按 Ctrl+C —— 什么都发不出去。'
$answer = Read-Host '你的输入'

if ($answer -cne '发送') {
    Write-Host ''
    Write-Host "已取消（输入内容不是「发送」）：没有发任何消息。" -ForegroundColor Yellow
    exit 0
}

# ---------------------------------------------------------------- 3. 真发（第三层）
Write-Host ''
Write-Host '正在发送……' -ForegroundColor DarkGray
$sent = Invoke-GroupSend -ExtraArgs @('--confirm', 'true') -Label '发送'

if ($sent.sent -eq $true) {
    $detail = "群=$($sent.group)，message_id=$($sent.message_id)"
    if ($null -ne $sent.elapsed_ms -and "$($sent.elapsed_ms)" -ne '') { $detail += "，耗时 $($sent.elapsed_ms) ms" }
    Write-Host "已发送：$detail" -ForegroundColor Green
    exit 0
}

Write-Host "opencli 返回 sent=$($sent.sent)（不是 true）：没有确认发出，别当成功。看上面的诊断字段。" -ForegroundColor Red
exit 1
