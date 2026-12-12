# 评论本地存档与检索（`tools\archive.mjs`）

最后更新：2026-12-12

摘要报完就没了？这个工具把**作品评论**抓成本地 JSONL，之后离线查「谁哪天在我视频下说了什么」。**纯只读**：只调 `opencli douyin videos` 与 `opencli douyin comments`，不发消息、不发评论。

## 1. 快速开始

```bash
node tools\archive.mjs sync --videos 3 --limit 50   # 抓最近 3 个作品、每个 50 条评论
node tools\archive.mjs sync --videos all            # 最近 100 个作品（适配器上限）
node tools\archive.mjs query --days 7               # 最近 7 天
node tools\archive.mjs stats                        # 存档概览
```

无子命令 = 打印帮助（exit 0）。

## 2. 参数

| 子命令 | 参数 | 默认 | 说明 |
|---|---|---|---|
| `sync` | `--videos N\|all` | `3` | 抓最近 N 个作品；`all` = `videos --limit 100` |
| `sync` | `--limit M` | `50` | 每个作品取 M 条评论，1~500 |
| `query` | `--days N` | 不限 | 只要最近 N 天（按评论 `time`，本地时间） |
| `query` | `--text 关键词` | 无 | **正文**子串匹配，不区分大小写 |
| `query` | `--user 昵称` | 无 | 昵称子串匹配，不区分大小写 |
| `query` | `--video <id>` | 无 | 按 `aweme_id` 精确匹配 |
| `query` | `--limit N` | `50` | 最多输出 N 条 |
| `query` | `--json` | 关 | 输出原始 JSON 数组（默认表格） |

多个条件之间是 **AND**；`query` 按评论时间倒序。

## 3. 存档格式

`tools\.archive\comments-YYYY-MM.jsonl`（UTF-8，每行一个 JSON，按月一个文件）

| 字段 | 类型 | 说明 |
|---|---|---|
| `cid` | string | 评论 ID，**去重键** |
| `aweme_id` | string | 作品 ID |
| `video_title` | string | 作品标题（完整，只折叠空白） |
| `user` | string | 评论者昵称 |
| `text` | string | 评论正文（完整） |
| `time` | string | 评论时间 `YYYY-MM-DD HH:mm`（本地） |
| `likes` / `replies` | number | 点赞数 / 回复数 |
| `ip` | string | IP 属地 |
| `pinned` / `author_digged` | bool | 置顶 / 作者赞过 |
| `archived_at` | string | 归档时刻，带本机偏移，如 `2026-12-12T20:10:00+08:00` |

写入语义：

- **`cid` 全局去重**：新增前先扫全部存档文件的 cid 集合，跨文件也去重。
- **只追加**：`appendFileSync` 逐批写；写前确认文件以换行结尾，半行不会把旧记录接坏。
- **按月分文件**：取评论 `time` 的月份；解析不出月份（如「12小时前」）时退回 `archived_at` 的月份。
- 目录 `tools\.archive\` 已在 `.gitignore` 里，**不要提交**。

## 4. 退出码

| 码 | 含义 |
|---|---|
| `0` | 成功（含「没有匹配」「暂无存档」） |
| `1` | `sync` 读作品列表失败（单条评论失败只记 `!` 行，不中断整体） |
| `2` | 参数错：`--days 0`、`--limit 0`、未知子命令/参数 |

## 5. 注意

- **别和 `tools\digest.mjs` 同时跑**：所有 `opencli douyin` 命令共用同一个暖标签，并行会互相抢标签、出假失败。本工具**不抢** `%USERPROFILE%\.opencli\dy-im.lock`（它是工具不是定时任务），但检测到该锁时会往 stderr 打一行提示。
- 所有请求**严格串行**，每条命令 30 秒浏览器预算；`sync` 里有失败的评论只打印 `!` 行并继续下一个作品。
- `comment_count = 0` 的作品直接跳过，不发 `comments` 请求。
- `--text` **只匹配正文**，不匹配标题；要按标题找请用 `--video` 或先看 `stats`/`query` 输出的 `video_title` 列。
- `--days` 按 `time` 解析，解析不出 `YYYY-MM-DD HH:mm` 的行会被跳过，并在 stderr 提示条数（存档里仍在，可用 `--text` / `--user` 查）。
- 只用现有的 `--limit`，不依赖 `comments` 的其它新参数（如 `--stop-at-cid`）。

## 6. 实测（2026-12-12）

| 动作 | 结果 |
|---|---|
| `sync --videos 2 --limit 20` | 新增 **22** 条、耗时 **42.7s** |
| 紧接着再跑一次 | 新增 **0**、跳过 22、耗时 **25.7s**（跨文件 cid 去重生效） |
| `stats` | 总 22 条 / 覆盖 2 个视频 / 最早 `2026-12-03 08:19` / 最新 `2026-12-12 17:33` |

第二次仍要 25.7s 是**省不掉的**：去重发生在拿到评论之后，每个作品照样得调一次 `comments`。
