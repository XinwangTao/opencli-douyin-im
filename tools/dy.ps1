#!/usr/bin/env pwsh
# dy.ps1 - one entry point for the five read-only Douyin commands.
#
# Thin wrapper around:
#   opencli douyin inbox [--unread] [-f table|json]
#   opencli douyin messages <target>
#   opencli douyin group-announcements <target>
#   opencli douyin group-members <target>
#   opencli douyin comments <target> [--limit N] [--all] [--with-replies]
#
# READ-ONLY: nothing in this file sends, replies, deletes or edits anything.
#
# Why a lock: all five commands share ONE warm `site:douyin` browser tab
# (siteSession:'persistent'). Two processes at once steal the tab from each
# other and produce bogus failures. The lock is a directory, same path the
# scripts in scripts\ use: %USERPROFILE%\.opencli\dy-im.lock
#
# Exit codes are forwarded from opencli (0 ok / 2 argument / 66 empty / 77 auth /
# 75 timeout). `dy unread` turns 66 ("no unread") into a friendly message + 0.
# `dy comments` is the exception in the other direction: there 66 means the video
# is missing/unreadable, so it is a real failure and is forwarded as 66. An empty
# comment list is NOT 66 — it is a successful read that returns zero rows (exit 0).
#
# Cold start: when no warm tab exists yet, the first `/chat` navigation takes
# 7~64s while the adapter budget is 25s, so the very first browser command tends
# to fail with exit 66 (hint mentions ensureChatPage). The data commands therefore
# retry ONCE, in place and still holding the lock, and only for that narrow shape
# (exit 66 + a cold-start hint). If the retry also fails, warm the tab by hand:
#   opencli douyin inbox --window foreground
# and retry.

$ErrorActionPreference = 'Stop'
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

$script:ToolDir     = $PSScriptRoot
$script:RepoRoot    = Split-Path -Parent $script:ToolDir
$script:LockPath    = Join-Path $env:USERPROFILE (Join-Path '.opencli' 'dy-im.lock')
$script:LockTimeout = 180
$script:StaleSec    = 300
$script:DefaultTimeout = 110

# ---------------------------------------------------------------- usage -------

function Write-DyUsage {
    Write-Output @'
dy - 抖音只读命令的统一入口（底层是 opencli douyin 的 5 条只读命令）

用法:
  dy inbox   [--unread] [-Limit N] [-Json]    列出会话（默认 20 条）
  dy unread                                   只看未读（= inbox --unread，66 视为没有未读）
  dy messages <群或人> [-Limit N] [-Json]     读某个会话最近的消息（默认 20 条）
  dy notices  <群> [-Limit N] [-Json]         读群公告（= group-announcements）
  dy members  <群> [-Limit N] [-Json]         读群成员（= group-members，含 user_id/total/truncated）
  dy comments <视频id或URL> [-Limit N] [-All|-StopAtCid <cid>] [-WithReplies] [-Json]
                                              读视频评论（= comments，默认 50 条）
  dy archive sync  [-Videos N] [-Limit M]     抓评论进本地存档（tools\archive.mjs，默认 3 个作品×50 条）
  dy archive query [-Days N] [-Text 词] [-User 昵称] [-Video id] [-Limit N]
                   [-Csv|-Json] [-Out 路径]   查本地存档（AND 条件，本地文件，不开浏览器）
  dy archive stats                            存档概览（总条数 / 覆盖视频 / 按月分文件）
  dy digest   [-Top N] [-Out 路径]            生成每日摘要 Markdown（tools\digest.mjs）
  dy check    [-Group 名称]                   跑 scripts\verify.ps1 验收
  dy doctor                                   环境自检（不开浏览器标签）
  dy -h | --help                              本帮助

参数:
  <群或人>    会话名子串（如 示例群）或 inbox 输出的 index 数字
  <视频id或URL> 纯数字视频 ID、douyin.com/video|note/<id> 链接或 v.douyin.com 短链
  -Limit N    条数上限。范围：inbox 1~100 / messages 1~200 / 公告 1~200 / 成员 1~500 / 评论 1~500
  -Json       输出 JSON 本体（等价 -f json）。已剥掉 "Update available" 等尾巴，
              可直接 | ConvertFrom-Json
  -All        comments：翻页到底（仍受 500 条上限保护）
  -StopAtCid <cid> comments：早停——翻到该 cid 立即停（不返回它，也不返回更早的），
             返回的是「比它新的」增量（= opencli 的 --stop-at-cid）；与 -All 互斥
  -WithReplies comments：附带平台内联的子回复预览（reply_preview）
  -f FMT      输出格式：table(默认) / json / csv / md / yaml / plain
  -Videos N   archive sync：抓最近 N 个作品（默认 3；也可以用 all）
  -Days N     archive query：只要最近 N 天（按评论 time）
  -Text 词    archive query：正文子串匹配（不区分大小写）
  -User 昵称  archive query：昵称子串匹配（不区分大小写）
  -Video id   archive query：按 aweme_id 精确匹配
  -Csv        archive query：导出 CSV（UTF-8 BOM + RFC4180 转义，Excel 直开不乱码）
  -Json       archive query：导出 JSON；与 -Csv 互斥（同给直接 exit 2）
  -Top N      digest 最多列多少条未读（默认 5）
  -Out PATH   digest 额外写入文件（UTF-8）；archive query 把结果写进该文件
               （不给则打 stdout；相对路径按当前目录解析）
  -Group X    check 用哪个群做验收（默认用 scripts\verify.ps1 的默认群）
  -TimeoutSec N   单条浏览器命令超时秒数（默认 110，写入 OPENCLI_BROWSER_COMMAND_TIMEOUT）
  -Unread     inbox 的 --unread 开关
  其余未知 --flag 原样转发给 opencli（例如 --window foreground）
  环境变量 OPENCLI_BIN 可指定 opencli 可执行文件（默认从 PATH 找；测试时可指向桩）

运行前提（很重要）:
  * 5 条命令共用一个暖标签。本工具用目录锁 %USERPROFILE%\.opencli\dy-im.lock
    串行化：拿不到锁最多等 180s；锁存在超过 5 分钟视为 stale，警告后强删再抢。
  * 冷启动要付 7~64s 首次导航，第一次慢是正常的。
  * 暖标签不存在时，数据命令（inbox/unread/messages/notices/members/comments）遇到
    「exit 66 + 冷启动 hint」会自动重试 1 次（仍在锁内）。若重试后仍是 66，
    先手动暖标签再重试：opencli douyin inbox --window foreground
  * 后台标签被 Chrome 节流会变成 26~70s 甚至 exit 75：先 --window foreground 跑一次。
  * 纯只读：不发送、不回复、不改任何设置。

例子:
  dy inbox --unread
  dy messages 示例群 --limit 40
  dy members 示例群 --json | ConvertFrom-Json
  dy comments 7000000000000000001 -Limit 3
  dy comments 7000000000000000001 -All -WithReplies -Json | ConvertFrom-Json
  dy comments 7000000000000000001 -Limit 20 -StopAtCid 7000000000000000002 -Json
  dy digest --top 10 --out digest.md
  dy archive sync -Videos 2 -Limit 20
  dy archive query -Days 7 -Csv -Out 评论.csv
  dy check

退出码:
  0 成功 / 2 参数错（含“该会话不是群”、视频 ID 解析不了、-All 与 -StopAtCid 同给）/ 66 空结果
  （unread 时视为“没有未读”并返回 0；comments 时视为“视频不存在/读失败”，
  按错误处理并透传 66；comments 读到 0 条评论是 exit 0 的空数组）
  / 77 未登录 / 75 超时 / 其它原样透传 opencli
'@
}

function Write-DyError {
    param([string]$Message)
    Write-Host "dy: $Message" -ForegroundColor Red
}

# ------------------------------------------------------------------ lock ------

function Enter-DyLock {
    param([int]$TimeoutSec = 180, [int]$StaleSec = 300)

    $parent = Split-Path -Parent $script:LockPath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $warned = $false
    $removals = 0

    while ($true) {
        try {
            New-Item -ItemType Directory -Path $script:LockPath -ErrorAction Stop | Out-Null
            try {
                $info = "pid=$PID`nstarted=$((Get-Date).ToString('o'))`nscript=$PSCommandPath"
                Set-Content -LiteralPath (Join-Path $script:LockPath 'owner.txt') -Value $info -Encoding utf8 -ErrorAction SilentlyContinue
            }
            catch { }
            return $true
        }
        catch { }

        if (Test-Path -LiteralPath $script:LockPath) {
            $age = 0
            try {
                $age = ((Get-Date) - (Get-Item -LiteralPath $script:LockPath).LastWriteTime).TotalSeconds
            }
            catch { }
            if ($age -gt $StaleSec -and $removals -lt 3) {
                $removals++
                Write-Host ("[lock] 锁已存在 {0}s（> {1}s），判定 stale，强删后重试：{2}" -f [int]$age, $StaleSec, $script:LockPath) -ForegroundColor Yellow
                Remove-Item -LiteralPath $script:LockPath -Recurse -Force -ErrorAction SilentlyContinue
                continue
            }
        }

        if ((Get-Date) -gt $deadline) {
            throw ("等待锁超时（{0}s）：{1}`n另一个 dy 命令正在使用浏览器暖标签。等它结束；确认无人使用后可手删该目录。" -f $TimeoutSec, $script:LockPath)
        }
        if (-not $warned) {
            Write-Host '[lock] 另一个 dy 命令正在使用浏览器暖标签，等待锁…' -ForegroundColor Yellow
            $warned = $true
        }
        Start-Sleep -Milliseconds 500
    }
}

function Exit-DyLock {
    try {
        Remove-Item -LiteralPath $script:LockPath -Recurse -Force -ErrorAction SilentlyContinue
    }
    catch { }
}

# ------------------------------------------------------------ opencli bin -----

function Get-DyOpencliCommand {
    # OPENCLI_BIN exists so the wrapper can be pointed at a stub in tests, or at an
    # opencli installed outside PATH. Without it we just resolve `opencli`.
    if ($env:OPENCLI_BIN -and $env:OPENCLI_BIN.Trim()) {
        return $env:OPENCLI_BIN.Trim()
    }
    $cmd = Get-Command opencli -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

# -------------------------------------------------------- cold start retry ----

# Narrow on purpose. Only `exit 66` that ALSO carries an adapter cold-start hint is
# retried: a plain 66 ("no data") must not be retried, and 75/77 must never be.
# Three markers because the hint has changed wording across adapter revisions.
$script:ColdStartMarkers = @(
    'ensureChatPage',
    '页面在时间预算内没准备好',
    '冷导航'
)

function Test-DyColdStartFailure {
    param([int]$Code, [string[]]$Lines)

    if ($Code -ne 66) { return $false }
    $text = [string]::Join("`n", @($Lines | Where-Object { $null -ne $_ }))
    if ([string]::IsNullOrEmpty($text)) { return $false }
    foreach ($marker in $script:ColdStartMarkers) {
        if ($text.IndexOf($marker, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $true
        }
    }
    return $false
}

function Invoke-DyOpencliCapture {
    # Capture stdout+stderr together so a cold-start 66 can be recognised; the
    # caller re-emits every line afterwards, so visible output is unchanged and
    # -Json still prints exactly ONE envelope (the failed attempt is dropped).
    param([string]$Opencli, [string[]]$Arguments)

    $lines = @(& $Opencli @Arguments 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    if ($null -eq $code) { $code = 1 }
    return [pscustomobject]@{ Lines = $lines; Code = [int]$code }
}

# ---------------------------------------------------------------- doctor ------

function Invoke-DyDoctor {
    $script:DoctorExit = 0
    $script:DoctorResults = New-Object System.Collections.Generic.List[object]

    # 1) opencli on PATH (or OPENCLI_BIN)
    $ocBin = Get-DyOpencliCommand
    if ($env:OPENCLI_BIN -and $env:OPENCLI_BIN.Trim()) {
        if (Test-Path -LiteralPath $env:OPENCLI_BIN.Trim()) {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "opencli（来自 OPENCLI_BIN）：$($env:OPENCLI_BIN.Trim())" })
        }
        else {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'FAIL'; Msg = "OPENCLI_BIN 指向的文件不存在：$($env:OPENCLI_BIN.Trim())" })
        }
    }
    elseif ($ocBin) {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "opencli 在 PATH：$ocBin" })
    }
    else {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'FAIL'; Msg = 'opencli 不在 PATH（npm install -g @jackwener/opencli）' })
    }

    $haveOpencli = [bool]$ocBin

    # 2) version
    $ver = $null
    if ($haveOpencli) {
        try {
            $ver = (@(& $ocBin --version 2>&1 | ForEach-Object { "$_" }) | Select-Object -First 1)
            if ($ver) { $ver = $ver.Trim() }
        }
        catch { $ver = $null }

        if ($ver -match '^\d+\.\d+\.\d+') {
            if ([int]($ver.Split('.')[0]) -ge 2) {
                $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "opencli 版本：v$ver" })
            }
            else {
                $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = "opencli 版本偏低：v$ver（需要 >= 2.0.3）" })
            }
        }
        else {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = 'opencli --version 没输出可识别的版本号' })
        }
    }

    # 3) daemon / browser-bridge connectivity (static probe: opens no douyin tab)
    if ($haveOpencli) {
        $docLine = $null
        try {
            $docRaw = @(& $ocBin doctor 2>&1 | ForEach-Object { "$_" })
            $docLine = $docRaw | Where-Object { $_.TrimStart().StartsWith('{"ok"') } | Select-Object -First 1
        }
        catch { $docLine = $null }

        if (-not $docLine) {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = 'opencli doctor 没返回可解析的 JSON（连通性未知）' })
        }
        else {
            try {
                $d = ($docLine | ConvertFrom-Json).data
                # Compare to $true explicitly: if `data` ever comes back as an array,
                # `if ($d.daemonRunning)` would be a non-empty array and always truthy.
                if ($d.daemonRunning -eq $true) {
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "daemon 运行中（v$([string]$d.daemonVersion)）" })
                }
                else {
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = 'daemon 未运行（第一条浏览器命令会自动拉起）' })
                }
                if ($d.extensionConnected -eq $true) {
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = '浏览器扩展已连接' })
                }
                else {
                    $why = $d.connectivity.error
                    if (-not $why) { $why = 'extension not connected' }
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = "浏览器扩展未连接：$why（命令若仍能跑可忽略；否则 opencli daemon restart）" })
                }
            }
            catch {
                $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = 'opencli doctor 的 JSON 解析失败' })
            }
        }
    }

    # 4) the five adapter files in the user override layer
    $adapterDir = Join-Path $env:USERPROFILE (Join-Path '.opencli' (Join-Path 'clis' 'douyin'))
    $required = @('im.js', 'inbox.js', 'messages.js', 'group-announcements.js', 'group-members.js')
    $present = New-Object System.Collections.Generic.List[string]
    foreach ($f in $required) {
        $p = Join-Path $adapterDir $f
        if (Test-Path -LiteralPath $p) {
            $kb = [math]::Round((Get-Item -LiteralPath $p).Length / 1KB, 1)
            $present.Add("$f ${kb}KB")
        }
        else {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'FAIL'; Msg = "适配器缺失：$p（跑 scripts\install.ps1）" })
        }
    }
    if ($present.Count -eq $required.Count) {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "5 个适配器已安装：$($present -join ' · ')" })
    }
    elseif ($present.Count -gt 0) {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = "只有 $($present.Count)/5 个适配器：$($present -join ' · ')" })
    }

    # 5) registration (static: `opencli list` reads the manifest, opens no tab)
    if ($haveOpencli) {
        $listLine = $null
        try {
            $listRaw = @(& $ocBin list --site douyin 2>&1 | ForEach-Object { "$_" })
            $listLine = $listRaw | Where-Object { $_.TrimStart().StartsWith('{"ok"') } | Select-Object -First 1
        }
        catch { $listLine = $null }

        if (-not $listLine) {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = 'opencli list --site douyin 没返回 JSON（注册状态未知）' })
        }
        else {
            try {
                $cmds = ($listLine | ConvertFrom-Json).data.commands
                $missing = New-Object System.Collections.Generic.List[string]
                $notRead = New-Object System.Collections.Generic.List[string]
                foreach ($name in @('inbox', 'messages', 'group-announcements', 'group-members')) {
                    $hit = $cmds | Where-Object { $_.command -eq "douyin $name" } | Select-Object -First 1
                    if (-not $hit) { $missing.Add($name) }
                    elseif ($hit.access -ne 'read') { $notRead.Add("$name=$($hit.access)") }
                }
                if ($missing.Count -eq 0 -and $notRead.Count -eq 0) {
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = 'opencli 已注册 4 条命令，全部 read' })
                }
                elseif ($missing.Count -gt 0) {
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'FAIL'; Msg = "opencli 未注册：$($missing -join ', ')（scripts\install.ps1 后重试）" })
                }
                if ($notRead.Count -gt 0) {
                    $script:DoctorResults.Add([pscustomobject]@{ Level = 'FAIL'; Msg = "以下命令不是只读：$($notRead -join ', ')" })
                }
            }
            catch {
                $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = 'opencli list 的 JSON 解析失败' })
            }
        }
    }

    # 6) leftover lock
    if (Test-Path -LiteralPath $script:LockPath) {
        $age = 0
        try { $age = ((Get-Date) - (Get-Item -LiteralPath $script:LockPath).LastWriteTime).TotalSeconds } catch { }
        if ($age -gt $script:StaleSec) {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = ("锁目录残留 {0}s（> {1}s，stale；下次运行会自动强删）：{2}" -f [int]$age, $script:StaleSec, $script:LockPath) })
        }
        else {
            $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = ("锁目录存在 {0}s，说明另一个 dy/verify 正在用浏览器：{1}" -f [int]$age, $script:LockPath) })
        }
    }
    else {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "锁目录空闲：$script:LockPath" })
    }

    # 7) node (digest) + verify.ps1
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $nv = $null
        try { $nv = (& node --version 2>&1 | Select-Object -First 1).Trim() } catch { }
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "node：$($nodeCmd.Source) $nv（dy digest 可用）" })
    }
    else {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = '找不到 node，dy digest 不可用（其余命令不受影响）' })
    }

    $verifyPath = Join-Path $script:RepoRoot (Join-Path 'scripts' 'verify.ps1')
    if (Test-Path -LiteralPath $verifyPath) {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "验收脚本就位：$verifyPath" })
    }
    else {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'WARN'; Msg = "验收脚本缺失：$verifyPath（dy check 不可用）" })
    }

    # 8) effective browser timeout
    $tv = $env:OPENCLI_BROWSER_COMMAND_TIMEOUT
    if ($tv) {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "OPENCLI_BROWSER_COMMAND_TIMEOUT=$tv" })
    }
    else {
        $script:DoctorResults.Add([pscustomobject]@{ Level = 'OK'; Msg = "OPENCLI_BROWSER_COMMAND_TIMEOUT 未设置（dy 默认 $script:DefaultTimeout）" })
    }

    # report
    foreach ($r in $script:DoctorResults) {
        switch ($r.Level) {
            'OK' { Write-Output ('[OK]   ' + $r.Msg) }
            'WARN' { Write-Output ('[WARN] ' + $r.Msg) }
            'FAIL' { Write-Output ('[FAIL] ' + $r.Msg) }
        }
    }

    $okCount = @($script:DoctorResults | Where-Object { $_.Level -eq 'OK' }).Count
    $warnCount = @($script:DoctorResults | Where-Object { $_.Level -eq 'WARN' }).Count
    $failCount = @($script:DoctorResults | Where-Object { $_.Level -eq 'FAIL' }).Count

    Write-Output ''
    Write-Output ("OK {0} · WARN {1} · FAIL {2}" -f $okCount, $warnCount, $failCount)
    if ($failCount -gt 0) {
        Write-Output "doctor 结论：不可用（先修 FAIL 项）"
        $script:DoctorExit = 1
    }
    elseif ($warnCount -gt 0) {
        Write-Output "doctor 结论：可用（$warnCount 项警告）"
    }
    else {
        Write-Output 'doctor 结论：可用'
    }
}

# ---------------------------------------------------------------- parsing -----

$rawArgv = @($args | ForEach-Object { [string]$_ })
if ($rawArgv.Count -eq 0) {
    Write-DyUsage
    exit 0
}

# normalize --key=value into two tokens
$argv = New-Object System.Collections.Generic.List[string]
foreach ($tok in $rawArgv) {
    if ($tok -match '^(--?[A-Za-z][A-Za-z0-9_-]*)=(.+)$') {
        $argv.Add($Matches[1])
        $argv.Add($Matches[2])
    }
    else {
        $argv.Add($tok)
    }
}

$verb       = $null
$target     = $null
$extra      = New-Object System.Collections.Generic.List[string]
$format     = 'table'
$limit      = $null
$top        = $null
$outFile    = $null
$groupName  = $null
$timeoutSec = $script:DefaultTimeout
$wantHelp   = $false
$unreadFlag = $false
$allFlag    = $false
$repliesFlag = $false
$stopAtCid  = $null
$csvFlag    = $false
$days       = $null
$textNeedle = $null
$userNeedle = $null
$videoId    = $null
$videosArg  = $null

$i = 0
while ($i -lt $argv.Count) {
    $tok = $argv[$i]
    $low = $tok.ToLowerInvariant()
    $next = $null
    if ($i + 1 -lt $argv.Count) { $next = $argv[$i + 1] }

    # NOTE: an if/elseif chain, NOT a switch. `continue` inside a switch does not
    # skip the code after the switch, so a switch here forwarded -Json twice.
    if ($low -in @('-h', '--help', '-help', '/?', 'help')) {
        $wantHelp = $true
        $i++
        continue
    }
    elseif ($low -in @('-json', '--json')) {
        $format = 'json'
        $i++
        continue
    }
    elseif ($low -in @('-f', '--format')) {
        if (-not $next) { Write-DyError '缺少 -f 的取值'; exit 2 }
        $format = $next.ToLowerInvariant()
        $i += 2
        continue
    }
    elseif ($low -in @('-limit', '--limit', '-l')) {
        if (-not $next) { Write-DyError '缺少 -Limit 的取值'; exit 2 }
        $limit = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-top', '--top')) {
        if (-not $next) { Write-DyError '缺少 -Top 的取值'; exit 2 }
        $top = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-out', '--out')) {
        if (-not $next) { Write-DyError '缺少 -Out 的取值'; exit 2 }
        $outFile = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-group', '--group')) {
        if (-not $next) { Write-DyError '缺少 -Group 的取值'; exit 2 }
        $groupName = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-timeoutsec', '--timeoutsec', '-timeout', '--timeout')) {
        if (-not $next) { Write-DyError '缺少 -TimeoutSec 的取值'; exit 2 }
        $timeoutSec = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-unread', '--unread')) {
        $unreadFlag = $true
        $i++
        continue
    }
    elseif ($low -in @('-all', '--all')) {
        $allFlag = $true
        $i++
        continue
    }
    elseif ($low -in @('-withreplies', '--withreplies', '--with-replies')) {
        $repliesFlag = $true
        $i++
        continue
    }
    elseif ($low -in @('-stopatcid', '--stopatcid', '-stop-at-cid', '--stop-at-cid')) {
        if (-not $next) { Write-DyError '缺少 -StopAtCid 的取值（已知 cid）'; exit 2 }
        $stopAtCid = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-csv', '--csv')) {
        $csvFlag = $true
        $i++
        continue
    }
    elseif ($low -in @('-days', '--days')) {
        if (-not $next) { Write-DyError '缺少 -Days 的取值'; exit 2 }
        $days = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-text', '--text')) {
        if (-not $next) { Write-DyError '缺少 -Text 的取值'; exit 2 }
        $textNeedle = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-user', '--user')) {
        if (-not $next) { Write-DyError '缺少 -User 的取值'; exit 2 }
        $userNeedle = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-video', '--video')) {
        if (-not $next) { Write-DyError '缺少 -Video 的取值（aweme_id）'; exit 2 }
        $videoId = $next
        $i += 2
        continue
    }
    elseif ($low -in @('-videos', '--videos')) {
        if (-not $next) { Write-DyError '缺少 -Videos 的取值（正整数或 all）'; exit 2 }
        $videosArg = $next
        $i += 2
        continue
    }

    if ($tok.StartsWith('-')) {
        $extra.Add($tok)
        $i++
        continue
    }
    if (-not $verb) {
        $verb = $low
    }
    elseif (-not $target) {
        $target = $tok
    }
    else {
        $extra.Add($tok)
    }
    $i++
}

if ($wantHelp) {
    Write-DyUsage
    exit 0
}

if (-not $verb) {
    Write-DyUsage
    exit 0
}

if ($format -notin @('table', 'plain', 'json', 'yaml', 'md', 'csv', 'yml', 'markdown')) {
    Write-DyError "-f 只能是 table/plain/json/yaml/md/csv（收到 '$format'）"
    exit 2
}
if ($format -eq 'yml') { $format = 'yaml' }
if ($format -eq 'markdown') { $format = 'md' }

if ($limit) {
    if ($limit -notmatch '^\d+$' -or [int]$limit -lt 1) {
        Write-DyError "-Limit 必须是正整数（收到 '$limit'）；各命令上限由 opencli 校验，本工具不做截断"
        exit 2
    }
}
if ($top) {
    if ($top -notmatch '^\d+$' -or [int]$top -lt 1) {
        Write-DyError "-Top 必须是正整数（收到 '$top'）"
        exit 2
    }
}
if ($timeoutSec -notmatch '^\d+$') {
    Write-DyError "-TimeoutSec 必须是整数秒（收到 '$timeoutSec'）"
    exit 2
}
$timeoutSec = [int]$timeoutSec
if ($timeoutSec -lt 20 -or $timeoutSec -gt 600) {
    Write-DyError "-TimeoutSec 必须落在 20~600 秒（收到 $timeoutSec）"
    exit 2
}

# archive-only flags. Refusing them on the other verbs beats forwarding them to
# opencli as unknown flags (where they'd fail late, after a warm-tab round trip).
$archiveOnly = New-Object System.Collections.Generic.List[string]
if ($csvFlag) { $archiveOnly.Add('-Csv') }
if ($null -ne $days) { $archiveOnly.Add('-Days') }
if ($null -ne $textNeedle) { $archiveOnly.Add('-Text') }
if ($null -ne $userNeedle) { $archiveOnly.Add('-User') }
if ($null -ne $videoId) { $archiveOnly.Add('-Video') }
if ($null -ne $videosArg) { $archiveOnly.Add('-Videos') }
if ($verb -ne 'archive' -and $archiveOnly.Count -gt 0) {
    Write-DyError ("$($archiveOnly -join ' / ') 只对 dy archive 有效（当前子命令：$verb）")
    exit 2
}
if ($null -ne $days -and ($days -notmatch '^\d+$' -or [int]$days -lt 1)) {
    Write-DyError "-Days 必须是正整数（收到 '$days'）"
    exit 2
}
if ($null -ne $videosArg -and $videosArg -ne 'all' -and ($videosArg -notmatch '^\d+$' -or [int]$videosArg -lt 1)) {
    Write-DyError "-Videos 必须是正整数或 all（收到 '$videosArg'）"
    exit 2
}

# --------------------------------------------------------------- dispatch -----

$subAliases = @{
    'messages'      = 'messages'
    'msg'           = 'messages'
    'notices'       = 'group-announcements'
    'notice'        = 'group-announcements'
    'announcements' = 'group-announcements'
    'members'       = 'group-members'
    'member'        = 'group-members'
    'comments'      = 'comments'
    'comment'       = 'comments'
}

$isData = ($verb -eq 'inbox') -or ($verb -eq 'unread') -or ($verb -in @('messages', 'msg', 'notices', 'notice', 'announcements', 'members', 'member', 'comments', 'comment'))

if ($isData) {
    $sub = if ($verb -eq 'inbox' -or $verb -eq 'unread') { 'inbox' } else { $subAliases[$verb] }
    $isUnread = ($verb -eq 'unread') -or ($unreadFlag -and $sub -eq 'inbox')

    if ($sub -ne 'inbox' -and [string]::IsNullOrWhiteSpace($target)) {
        if ($sub -eq 'comments') {
            Write-DyError '缺少 <视频id或URL>。用法：dy comments <视频ID|视频链接|v.douyin.com 短链> [-Limit N] [-All|-StopAtCid <cid>] [-WithReplies] [-Json]'
        }
        else {
            Write-DyError "缺少 <群或人>。用法：dy $verb <群名子串|index> [-Limit N] [-Json]"
        }
        exit 2
    }

    # -All / -WithReplies / -StopAtCid are comments-only flags; refusing them elsewhere is
    # better than silently dropping them (they used to fall through to opencli as unknown).
    if ($sub -ne 'comments') {
        if ($allFlag) { Write-DyError '-All 只对 comments 有效'; exit 2 }
        if ($repliesFlag) { Write-DyError '-WithReplies 只对 comments 有效'; exit 2 }
        if ($stopAtCid) { Write-DyError '-StopAtCid 只对 comments 有效'; exit 2 }
    }
    # The CLI rejects this pair too, but only after a warm-tab round trip and with a
    # message about --all/--stop-at-cid; failing here is faster and names the dy flags.
    if ($sub -eq 'comments' -and $allFlag -and $stopAtCid) {
        Write-DyError '-All 与 -StopAtCid 不能同时用：-All 是「翻到底」全量读，-StopAtCid 是「翻到该 cid 就停」增量读。要全量去掉 -StopAtCid；要增量去掉 -All'
        exit 2
    }

    $opencli = Get-DyOpencliCommand
    if (-not $opencli) {
        Write-DyError '找不到 opencli。先安装：npm install -g @jackwener/opencli，或用 OPENCLI_BIN 指定路径（然后跑 dy doctor）'
        exit 1
    }
    if (($opencli -match '[\\/]') -and -not (Test-Path -LiteralPath $opencli)) {
        Write-DyError "opencli 可执行文件不存在：$opencli（OPENCLI_BIN 指错了？）"
        exit 1
    }

    $fullArgs = New-Object System.Collections.Generic.List[string]
    $fullArgs.Add('douyin')
    $fullArgs.Add($sub)
    if ($sub -ne 'inbox' -and $target) { $fullArgs.Add($target) }
    if ($isUnread) { $fullArgs.Add('--unread') }
    if ($sub -eq 'comments') {
        if ($allFlag) { $fullArgs.Add('--all') }
        if ($stopAtCid) { $fullArgs.Add('--stop-at-cid'); $fullArgs.Add([string]$stopAtCid) }
        if ($repliesFlag) { $fullArgs.Add('--with-replies') }
    }
    foreach ($e in $extra) { $fullArgs.Add($e) }
    if ($limit) { $fullArgs.Add('--limit'); $fullArgs.Add([string]$limit) }
    $fullArgs.Add('-f'); $fullArgs.Add($format)

    $lockHeld = $false
    $code = 0
    try {
        try {
            $lockHeld = Enter-DyLock -TimeoutSec $script:LockTimeout -StaleSec $script:StaleSec
        }
        catch {
            Write-DyError $_.Exception.Message
            exit 1
        }

        $env:OPENCLI_BROWSER_COMMAND_TIMEOUT = [string]$timeoutSec

        # Always capture (see Invoke-DyOpencliCapture) because a cold start can only
        # be recognised from the output. The retry stays INSIDE this lock on purpose:
        # releasing it would let another dy/verify process steal the warm tab between
        # the two attempts. At most 2 invocations total, never a loop.
        $lines = @()
        $code = 0
        $coldStart = $false
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            $run = Invoke-DyOpencliCapture -Opencli $opencli -Arguments $fullArgs
            $lines = @($run.Lines)
            $code = $run.Code
            $coldStart = Test-DyColdStartFailure -Code $code -Lines $lines
            if (-not $coldStart) { break }
            if ($attempt -eq 1) {
                [Console]::Error.WriteLine('[dy] 冷启动未在预算内就绪（暖标签缺失），自动重试 1 次…')
                continue
            }
            # Attempt 2 cold-failed too: exit 66 and the original hint are forwarded
            # unchanged below (nothing is swallowed).
            [Console]::Error.WriteLine('[dy] 冷启动重试后仍未就绪；先手动跑 opencli douyin inbox --window foreground 暖标签，再重试。')
        }

        # `dy unread` maps a plain 66 ("no unread") to a friendly message + 0 — but a
        # cold-start 66 is a real failure, NOT "no unread", so that branch must not
        # swallow it (otherwise a broken warm tab looks like an empty inbox).
        if ($isUnread -and $code -eq 66 -and -not $coldStart) {
            if ($format -eq 'json') {
                Write-Output '{"ok":true,"data":[],"note":"没有未读"}'
            }
            else {
                Write-Output '没有未读（inbox --unread 返回 exit 66 / EMPTY_RESULT）'
            }
            $code = 0
        }
        elseif ($format -eq 'json') {
            $jsonLine = $lines | Where-Object { $_.TrimStart().StartsWith('{"ok"') } | Select-Object -First 1
            if ($jsonLine) {
                Write-Output $jsonLine
            }
            else {
                # No envelope found: never swallow the real output, surface it as-is.
                $lines | ForEach-Object { Write-Output $_ }
            }
        }
        else {
            $lines | ForEach-Object { Write-Output $_ }
        }
    }
    finally {
        if ($lockHeld) { Exit-DyLock }
    }
    exit $code
}

switch ($verb) {
    'digest' {
        $digestPath = Join-Path $script:ToolDir 'digest.mjs'
        if (-not (Test-Path -LiteralPath $digestPath)) {
            Write-DyError "找不到 $digestPath"
            exit 1
        }
        $node = Get-Command node -ErrorAction SilentlyContinue
        if (-not $node) {
            Write-DyError '找不到 node（digest 需要 Node.js）'
            exit 1
        }
        $nodeArgs = New-Object System.Collections.Generic.List[string]
        $nodeArgs.Add($digestPath)
        if ($top) { $nodeArgs.Add('--top'); $nodeArgs.Add([string]$top) }
        if ($outFile) { $nodeArgs.Add('--out'); $nodeArgs.Add($outFile) }
        foreach ($e in $extra) { $nodeArgs.Add($e) }
        # digest.mjs reads this for its serial opencli calls.
        $env:OPENCLI_BROWSER_COMMAND_TIMEOUT = [string]$timeoutSec
        & node @nodeArgs
        exit $LASTEXITCODE
    }

    { $_ -in @('check', 'verify') } {
        $verifyPath = Join-Path $script:RepoRoot (Join-Path 'scripts' 'verify.ps1')
        if (-not (Test-Path -LiteralPath $verifyPath)) {
            Write-DyError "找不到 $verifyPath（scripts\ 还没就位？）"
            exit 1
        }
        $checkArgs = @('-NoProfile', '-File', $verifyPath)
        if ($groupName) { $checkArgs += @('-Group', $groupName) }
        $checkArgs += @('-TimeoutSec', [string]$timeoutSec)
        foreach ($e in $extra) { $checkArgs += $e }
        & pwsh @checkArgs
        exit $LASTEXITCODE
    }

    { $_ -in @('doctor', 'env') } {
        $script:DoctorExit = 0
        Invoke-DyDoctor
        exit $script:DoctorExit
    }

    'archive' {
        # 薄封装：所有过滤/排序/转义都在 tools\archive.mjs 里，这里只做参数翻译。
        $archivePath = Join-Path $script:ToolDir 'archive.mjs'
        if (-not (Test-Path -LiteralPath $archivePath)) {
            Write-DyError "找不到 $archivePath"
            exit 1
        }
        $node = Get-Command node -ErrorAction SilentlyContinue
        if (-not $node) {
            Write-DyError '找不到 node（archive 需要 Node.js）'
            exit 1
        }

        $archiveSub = if ([string]::IsNullOrWhiteSpace($target)) { '' } else { $target.ToLowerInvariant() }
        if ($archiveSub -notin @('sync', 'query', 'stats')) {
            $got = if ([string]::IsNullOrWhiteSpace($target)) { '没给' } else { "收到 '$target'" }
            Write-DyError "archive 需要子命令 sync / query / stats（$got）。用法：dy archive <sync|query|stats> …"
            exit 2
        }

        # -Csv 与 -Json/-f 互斥。在 dy 层就拦住：等 archive.mjs 报错也行，但那时
        # 用户已经以为拿到的是 CSV 了。
        if ($csvFlag -and $format -notin @('table', 'csv')) {
            $formatLabel = if ($format -eq 'json') { '-Json' } else { "-f $format" }
            Write-DyError "-Csv 与 $formatLabel 互斥：要 CSV 去掉 $formatLabel；要 $formatLabel 去掉 -Csv"
            exit 2
        }
        if ($archiveSub -eq 'query' -and $format -notin @('table', 'csv', 'json', 'md')) {
            Write-DyError "archive query 只支持 table/csv/json/md（收到 -f $format）"
            exit 2
        }

        # 哪些开关只对 query 有效：sync 只有 -Videos/-Limit，stats 什么都不收。
        $queryOnly = New-Object System.Collections.Generic.List[string]
        if ($csvFlag) { $queryOnly.Add('-Csv') }
        if ($format -ne 'table') { $queryOnly.Add('-Json/-f') }
        if ($null -ne $days) { $queryOnly.Add('-Days') }
        if ($null -ne $textNeedle) { $queryOnly.Add('-Text') }
        if ($null -ne $userNeedle) { $queryOnly.Add('-User') }
        if ($null -ne $videoId) { $queryOnly.Add('-Video') }
        if ($null -ne $outFile) { $queryOnly.Add('-Out') }
        if ($archiveSub -ne 'query' -and $queryOnly.Count -gt 0) {
            Write-DyError ("$($queryOnly -join ' / ') 只对 dy archive query 有效（当前：archive $archiveSub）")
            exit 2
        }
        if ($archiveSub -ne 'sync' -and $null -ne $videosArg) {
            Write-DyError "-Videos 只对 dy archive sync 有效（当前：archive $archiveSub）"
            exit 2
        }

        $nodeArgs = New-Object System.Collections.Generic.List[string]
        $nodeArgs.Add($archivePath)
        $nodeArgs.Add($archiveSub)

        if ($archiveSub -eq 'sync') {
            if ($null -ne $videosArg) { $nodeArgs.Add('--videos'); $nodeArgs.Add([string]$videosArg) }
            if ($limit) { $nodeArgs.Add('--limit'); $nodeArgs.Add([string]$limit) }
        }
        elseif ($archiveSub -eq 'query') {
            if ($null -ne $days) { $nodeArgs.Add('--days'); $nodeArgs.Add([string]$days) }
            if ($null -ne $textNeedle) { $nodeArgs.Add('--text'); $nodeArgs.Add([string]$textNeedle) }
            if ($null -ne $userNeedle) { $nodeArgs.Add('--user'); $nodeArgs.Add([string]$userNeedle) }
            if ($null -ne $videoId) { $nodeArgs.Add('--video'); $nodeArgs.Add([string]$videoId) }
            if ($limit) { $nodeArgs.Add('--limit'); $nodeArgs.Add([string]$limit) }
            if ($csvFlag -or $format -eq 'csv') { $nodeArgs.Add('--export'); $nodeArgs.Add('csv') }
            elseif ($format -eq 'json') { $nodeArgs.Add('--json') }
            elseif ($format -eq 'md') { $nodeArgs.Add('--export'); $nodeArgs.Add('md') }
            if ($null -ne $outFile) { $nodeArgs.Add('--out'); $nodeArgs.Add([string]$outFile) }
        }

        # 未知 -flag 原样转发（其它子命令也是这个约定）；多出来的位置参数没有意义。
        foreach ($e in $extra) {
            if ($e.StartsWith('-')) { $nodeArgs.Add($e) }
            else {
                Write-DyError "archive $archiveSub 不接受位置参数 '$e'"
                exit 2
            }
        }

        if ($archiveSub -eq 'sync') {
            # sync 会调 opencli douyin videos/comments（要暖标签），必须和别的数据
            # 命令一样串行；query/stats 只读本地 JSONL，不碰浏览器，也就不拿锁。
            $lockHeld = $false
            $code = 0
            try {
                try {
                    $lockHeld = Enter-DyLock -TimeoutSec $script:LockTimeout -StaleSec $script:StaleSec
                }
                catch {
                    Write-DyError $_.Exception.Message
                    exit 1
                }
                $env:OPENCLI_BROWSER_COMMAND_TIMEOUT = [string]$timeoutSec
                & node @nodeArgs
                $code = $LASTEXITCODE
            }
            finally {
                if ($lockHeld) { Exit-DyLock }
            }
            if ($null -eq $code) { $code = 1 }
            exit $code
        }

        & node @nodeArgs
        exit $LASTEXITCODE
    }

    default {
        Write-DyError "未知子命令 '$verb'。跑 dy --help 看用法。"
        exit 2
    }
}
