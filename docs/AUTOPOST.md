# 自动发送队列（autopost）

`tools\autopost.mjs` 只负责三件事：**什么时候该发哪条、发没发过、日志怎么记**。
真正发送交给 `opencli douyin group-send <群名> "<文本>" --confirm`。
它不碰浏览器、不解析 DOM、不改 `tools\dy.ps1`；**默认 dry-run，不真发**。

## 快速开始

```powershell
# 1) 复制样例，改成自己的群名、时间、文案（样例用「示例群」，无真实群名）
Copy-Item tools\autopost.example.json tools\autopost.json

# 2) dry-run：只打印到点的条目，并让发送命令自己 dry-run（不带 --confirm）
node tools\autopost.mjs --config tools\autopost.json

# 3) 确认没问题再真发
node tools\autopost.mjs --config tools\autopost.json --commit

# 测试用：假装「现在是某个时间」（建议带时区）
node tools\autopost.mjs --config tools\autopost.json --now 2026-12-12T09:00:00+08:00 --commit
```

参数：`--config <路径>`（必填）、`--commit`、`--now <ISO>`、`--state <路径>`、`--retry-pending`、`-h`。

## 配置格式

```json
{
  "group": "示例群",
  "timezone": "Asia/Shanghai",
  "min_gap_sec": 5,
  "items": [
    { "id": "2026-12-12-0900", "at": "2026-12-12T09:00:00+08:00", "text": "今日公告：..." }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `group` | 默认群名；条目可用自己的 `group` 覆盖 |
| `timezone` | 可选，IANA 时区（只用于校验与提示） |
| `min_gap_sec` | 两条之间的间隔，默认 5，**最小 3**（低于 3 直接报错） |
| `items[].id` | **必填、全局唯一**——这是「发没发过」的键，改 id 等于当成新条目再发一次 |
| `items[].at` | ISO8601，**必须带时区**（`Z` 或 `+08:00`） |
| `items[].text` | 非空、≤500 字；超了报错，**不静默截断** |
| `items[].group` | 可选，覆盖顶层群名 |

硬限制：串行发送；**单次最多 10 条**，到点超过 10 条直接 exit 2 且一条不发（防配置写错刷屏）。

## 状态文件与三条防重复规则

默认 `tools\.autopost-state.json`（已加进 `.gitignore`，**别提交、别删**）：

```json
{ "sent": { "<id>": { "pending": false, "ok": true, "exit": 0,
  "at_utc": "2026-12-12T01:00:00.000Z", "group": "示例群",
  "text_sha256": "…", "attempts": 1, "started_utc": "…" } } }
```

1. **先落 `pending:true` 再调用**：进程中途崩掉只会留下 `pending:true`，不会退化成「没发过」。
2. **`pending:true` 且 `at_utc` 超过 10 分钟 = 上次崩了**：不自动重发，打印 `pending-warn`；
   人工确认那条确实没发出去，才加 `--retry-pending`。**宁可漏发一条，也不重复发到几百人的群。**
3. **写入原子**（同目录临时文件 + fsync + rename）。状态文件损坏时直接 exit 2，不猜成空状态
   （猜成空 = 全部重发）。

其余语义：`ok:true` = 已发过，跳过且 0 次调用；`ok:false` = 上次失败，下次自动重试；
`pending:true` 且未满 10 分钟 = 视作别处在发，本次跳过。两条保守分支：同 id 的 `text`
改过仍跳过（只警告，要发新文案请换 id）；记录格式异常也按 `pending-warn`（不猜成没发过）。

## 发送契约与退出码

`opencli douyin group-send <群名> "<文本>" [--confirm]`：不带 `--confirm` 只 dry-run
（autopost 在 dry-run 模式下**也不带**，双层保险）；成功 `{"ok":true,"data":{…}}`，
失败 `{"ok":false,"error":{…}}` + 非 0 退出码。
冷启动（`exit 66` 且提示含 `ensureChatPage` / `页面在时间预算内没准备好` / `冷导航`）自动重试 1 次。

`--commit` 下如果它仍回 `dry_run:true`，说明 `--confirm` 没传进去（或该命令实现有问题），
autopost 记 `ok:false` + 非 0 退出码并重试，**绝不会当成已发送**。

退出码：`0` 正常（含没有到点的）/ `1` 至少一条发送失败 / `2` 配置或参数错、拿不到锁。
日志只写 stdout，逐条一行：
`[autopost] <ISO> id=... group=... status=sent|failed|skipped|pending-warn …`

## 暖标签锁（只 --commit 拿）

`--commit` 时先抢 `%USERPROFILE%\.opencli\dy-im.lock`——与 `tools\dy.ps1` / `tools\digest.mjs`
**同一把锁**（那几个命令共用同一个 `site:douyin` 暖标签）。被占就每 0.5s 轮询等待
（默认 180s，`AUTOPOST_LOCK_TIMEOUT_SEC` 可调；存在超过 300s 的锁判 stale 强删）。
等不到锁 → 打印等待 + **exit 2，一条都不发，绝不绕锁直发**。dry-run 不碰浏览器，也不拿锁。

## 挂 Windows 任务计划

浏览器需要**已登录的暖标签**，所以任务必须「只在用户登录时运行」（别用 S4U / 别勾
"Run whether user is logged on or not"，否则没有桌面会话可附着）：

```powershell
schtasks /Create /TN "douyin-autopost" /SC MINUTE /MO 5 /F ^
  /TR "\"C:\Program Files\nodejs\node.exe\" \"F:\projects\opencli-douyin-im\tools\autopost.mjs\" --config \"F:\projects\opencli-douyin-im\tools\autopost.json\" --commit"
```

每 5 分钟跑一次即可：没到点的条目 0 次调用；发过的条目 0 次调用。先用不带 `--commit` 的
版本手动跑一遍确认条目挑得对。查看/删除：`schtasks /Query /TN douyin-autopost`、`/Delete /TN douyin-autopost`。

## 风险提示

- **群发不可撤回**：500 人群发错一条收不回来。第一次上线建议先 dry-run，再挑一个只有自己的群验证。
- **id 就是幂等键**：改 id、删状态文件、换 `--state` 路径，都等于「当它没发过」——会重发。
- **锁**：`--commit` 会等待共享暖标签锁（上界 180s），任务计划间隔别太密；被占时宁可 exit 2 不绕锁。
- **`--commit` 下仍回 `dry_run=true`** 就是 bug（`--confirm` 没透传）：会记失败并重试，别把它当成「已发」。
- 平台风控与条款：频率、内容合规由使用者自负；`min_gap_sec` 不要调到 3 秒以下。
- 系统时间/时区错会让 `at` 判断错位；`at` 一律写带时区的绝对时间。
- 状态文件是唯一防重复依据：备份、别手工编辑成非法 JSON。
