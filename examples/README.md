# examples · 复制粘贴就能跑的示例

先把 6 条命令装进 opencli（一次即可）：

```powershell
pwsh scripts\install.ps1
```

`opencli douyin inbox` 能跑通，下面每个示例都能直接跑。示例之间互相独立，输出默认落在 `out\`（已进 `.gitignore`，不会被提交）。

| 文件 | 解决什么问题 | 怎么跑 | 依赖 |
|---|---|---|---|
| [01-inbox-to-json.ps1](01-inbox-to-json.ps1) | 会话列表导出 JSON，并按未读数打印前 5 | `pwsh -NoProfile -File examples\01-inbox-to-json.ps1` | opencli |
| [02-export-comments-csv.ps1](02-export-comments-csv.ps1) | 某条视频的评论导成 CSV，Excel 直开不乱码（UTF-8 BOM + RFC4180） | `pwsh -NoProfile -File examples\02-export-comments-csv.ps1 -AwemeId <视频ID>` | opencli |
| [03-daily-digest.ps1](03-daily-digest.ps1) | 生成当天摘要 markdown：`out\digest-YYYY-MM-DD.md` | `pwsh -NoProfile -File examples\03-daily-digest.ps1` | Node 18+、opencli |
| [04-watch-new-comments.mjs](04-watch-new-comments.mjs) | 轮询新评论，只打印上一轮之后新增的 cid | `node examples\04-watch-new-comments.mjs --aweme <视频ID> --once` | Node 18+、opencli |
| [05-group-members-to-csv.ps1](05-group-members-to-csv.ps1) | 群成员导 CSV（`index,name,role,user_id`） | `pwsh -NoProfile -File examples\05-group-members-to-csv.ps1 -Group <你的群名>` | opencli |
| [06-send-dryrun.ps1](06-send-dryrun.ps1) | 唯一会写数据的示例：dry-run → 人工输入「发送」→ 才真发 | 加 `-DryRunOnly` 只看不发；去掉它走确认流程 | opencli |

## 共用约定

- **参数一律必填、不预置真实 ID / 群名**：`<视频ID>`、`<你的群名>` 自己替换。
- **六条 douyin 命令共用一个暖标签，必须串行**：不要并发跑，也不要在循环里并发调（04 就是串行）。
- **退出码**：`0` 成功；`66` 空结果 / 没匹配到；`75` 超时（先 `--window foreground`）；`77` 未登录。完整表见 `docs\USAGE.md`。
- **真实数据只在 `out\`**：CSV / JSON 含真实昵称、uid，别提交（`out/`、`*.out.json` 已忽略）。
- PowerShell 脚本是 **UTF-8 带 BOM + CRLF**：Windows PowerShell 5.1 下中文也不乱码。
- 06 是唯一会真发消息的示例：**先跑 `-DryRunOnly`**，确认目标群和文本对了，再走人工确认。
