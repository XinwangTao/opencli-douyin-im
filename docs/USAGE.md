# 抖音 IM / 评论命令 · 用户手册

最后更新：2026-12-12

6 条命令：5 条只读（`access:read`，只点开/滚动，不发消息）+ 1 条写（`group-send`，默认 dry-run，带 `--confirm` 才真发）。实现在 `~/.opencli/clis/douyin/`（覆盖层）。

## 1. 一页速查

| 命令 | 语法 | 参数 / 默认 | 输出列 |
|---|---|---|---|
| 会话列表 | `opencli douyin inbox [--limit N] [--unread]` | `--limit` 默认 **20**，1~100；`--unread` 默认 false | `index,name,last_message,time,unread,type,truncated` |
| 读消息 | `opencli douyin messages <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 | `index,sender,text,kind` |
| 群公告 | `opencli douyin group-announcements <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 | `index,publisher,time,text,truncated` |
| 群成员 | `opencli douyin group-members <关键词\|index> [--limit N]` | `--limit` 默认 **50**，1~500 | `index,name,role,user_id,total,truncated` |
| 视频评论 | `opencli douyin comments <视频ID\|链接\|短链> [--limit N] [--all] [--stop-at-cid <cid>] [--with-replies]` | `--limit` 默认 **50**，1~500；`--all` 翻到 `has_more=0`；`--stop-at-cid` 早停（与 `--all` **互斥**）；`--with-replies` 附 `reply_preview` | `index,cid,user,text,likes,replies,time,ip,pinned,author_digged,reply_preview,total,has_more,stopped_at_known,scanned` |
| 群发消息 | `opencli douyin group-send <关键词\|index> "<文本>" [--confirm] [--replace-draft]` | 文本 1~500 字符；`--confirm` 才真发，否则只做只读 dry-run | `dry_run,sent,group,is_group,editor_found,button_found,button_enabled,editor_empty,chars,will_send,message_id,matched_position,text,elapsed_ms` |

公共开关：
- `-f table|json`：输出格式，脚本用 json。
- `--site-session ephemeral`：不用暖标签（更慢）。
- `--window foreground|background`：自动化窗口位置，默认 background。
- `<target>` 解析（后 3 条共用）：先会话名**精确**再**子串**（忽略大小写、剥掉 `（2）` 角标）；都没命中且是纯数字才当 inbox 的 `index`（1 起）。

`--stop-at-cid <cid>`（只有 `comments`）：时间倒序，翻到该 cid 立即停，不返回它也不返回更早的（见 §3 两列）。与 `--all` 互斥（exit 2）。`dy.ps1` 里对应 `-StopAtCid <cid>`，同样与 `-All` 互斥。

## 2. 典型用法

```bash
opencli douyin inbox                          # 看全部会话
opencli douyin inbox --unread                 # 只看有未读的（一个都没有 → exit 66）
opencli douyin inbox --limit 100 -f json      # 尽量翻到底，脚本消费
opencli douyin messages "示例群" --limit 30   # 读某个群最近 30 条
opencli douyin messages "示例" -f json         # 子串匹配 + json
opencli douyin messages 2 --limit 10          # 用 inbox 里的 index 定位（纯数字才当 index）
opencli douyin group-announcements "示例群"   # 群公告
opencli douyin group-members "示例群" --limit 20   # 群里前 20 个成员
opencli douyin comments 7000000000000000001 --limit 2 -f table   # 读某条视频的评论（只读）
opencli douyin comments 7000000000000000001 --stop-at-cid 7000000000000000002   # 早停：只要比这条 cid 新的（与 --all 互斥，同给 exit 2）
opencli douyin group-send "示例群" "今晚 8 点开会"             # dry-run：只检查输入框和发送键，不输入、不发
```

## 3. 列语义（看到这个值代表什么）

| 列 | 含义 |
|---|---|
| `unread` | 会话名角标里的数字（`示例群（2）` → 2）；`0` = 没有角标，不是「读过了」的官方证明。 |
| `type` | DOM 判定：挂 `commonConversationIcon*` = `group`，挂 `commonIMAvatar*` = `direct`，两者都无 = `unknown`（不靠预览文字猜）。 |
| `kind` | `text` = 有文字；`non-text` = 图片/表情/卡片，此时 `text` 为空（不伪造内容）。 |
| `role` | 群内身份，取自页面真实标签：`群主` / `管理员` / `成员`；取不到留空（不猜）。 |
| `user_id` | 成员的抖音 uid，从 React fiber 的 `participant.userId` 读；**成员去重就是靠它精确判重**，空串 = 该行 fiber 里没 uid（此时退回「名字+role」判重）。 |
| `total` | `group-members`：群成员总数，来自面板标题 `群成员(500)` 的括号；`comments`：该视频评论总数（**含子回复**，每行重复；列表只返一级评论，故与行数不等是正常的）。`0` = 没解析到，不是「没人」。 |
| `truncated` | `false` 才代表这个命令的「全量」。inbox：列表预算内翻到底；群成员：`collected < total`；群公告：DOM 卡片多于返回条数。`true` = 只拿到可见部分。 |
| `has_more` | 只有 `comments` 有：`true` = 还有没取到的评论（被 `--limit` / `--all` 上限截断，或某页被限流），列表不完整。 |
| `stopped_at_known` | 只有 `comments` 有：`true` = 给了 `--stop-at-cid` 且真的翻到了那条已知 cid。此时返回的是**比它新的**增量（不含它、也不含更早的），`has_more` 恒为 `false`——增量已读全，不算截断。`false` = 没给这个参数，或翻完都没命中。 |
| `scanned` | 只有 `comments` 有：本次实际扫过多少条一级评论，**含命中的那条**（所以 `stopped_at_known=true` 时 `scanned` 比返回行数多 1）。用来判断「这次到底读了多少」。 |
| `dry_run` / `sent` | 只有 `group-send` 有：`dry_run=true` = 这次只做了只读检查，没输入、没点发送；`sent=true` 才代表在消息区看到了新的一行。 |

## 4. 退出码

| 码 | 含义 | 遇到怎么办 |
|---|---|---|
| 0 | 成功 | `comments` 返回 `[]` = 这个视频没有评论，**不是失败** |
| 2 | 参数错：`--limit` 非法/越界（不 clamp）、缺 target、index 越界、目标不是群聊 | 看 stderr 的 hint（会列可用会话名/群名），改参数重跑 |
| 66 | 空结果：没匹配到会话/群里没公告/面板没渲染/`--unread` 过滤后为空；`comments` 视频不存在/读失败 | 先跑 `inbox` 确认名字；`--unread` 为空时看 hint 里的 `truncated` |
| 75 | 超时（opencli 60s 强杀） | 见 §6 第 1 条，先 `--window foreground` 跑一次 |
| 77 | 未登录（`www.douyin.com` 会话失效） | 在 Chrome 里打开 `https://www.douyin.com/chat` 登录后重跑 |

## 5. 三个必须知道的运行代价

1. **不能并发**：六条命令共用同一个暖标签（`siteSession:'persistent'`，`site:douyin`）。同时跑会互相抢标签、互相打断；串行没问题。
2. **冷启动慢是正常的**：无暖标签（首次 / 被关 / 重启）要付一次 `/chat` 冷导航，实测 **7~40s**，必然超 20s 目标；第二条起 3~8s。
3. **后台标签被 Chrome 节流**：被遮挡时单趟 `evaluate` 达 26~70s，六条命令全 exit 75；处置：先 `opencli douyin inbox --window foreground` 拉前台。

## 6. 故障排查

| 症状 | 原因 | 处置 |
|---|---|---|
| exit 75 / 60s 被杀 | 冷导航吃满预算，或标签被节流 | `--window foreground` 跑一次；必要时 `OPENCLI_BROWSER_COMMAND_TIMEOUT=120`；再重试 |
| 群成员只回 4~5 行，看着像全部 | 面板只挂了前几行、虚拟 spacer 还没布局 | 看 `truncated=true` / `total=500`；命令已自动「聊天→设置→重开」重试一次，仍少就重跑或降 `--limit` |
| `sender` 为空 | 1:1 私信 DOM 没有发送者节点；群里连续发言也只在块首行渲染名字 | 平台事实，不是 bug；不要按气泡左右侧去猜 |
| `text` 为空 | 该条是图片/表情/卡片，`kind=non-text` | 正常；要看内容需要图片 OCR/人工 |
| 找不到会话名 / exit 66 | 名字对不上，或列表被预算截断 | 先跑 `inbox` 抄准确名字；hint 会列可用会话名；换更短的子串 |
| `messages 2` 点错会话 | 纯数字会**先按名字**匹配，再退回 index | 想按 index 就保证没有会话名含这个数字；否则直接用名字 |
| exit 2 说「不是群聊」 | 目标是 1:1 私信（右侧无 聊天/公告/收藏/设置 tab 条） | 群命令只接受群；私信用 `messages` |
| exit 66 说「**是群**，但面板没渲染」 | 冷标签/后台窗口/面板未布局（不是数据问题） | 命令已自动重跑一次并写清「已重试 N 次 + 暖标签 URL」；还失败就再跑一次，别当成群不存在 |
| `请求失败：Failed to fetch；页面域 <host>，readyState <state>` | 暖标签不在 `douyin.com` 域，非签名问题 | 域守卫自动导航回 `douyin.com`；仍不对报「页面不在 douyin.com 域…」 |
| `tab list --session "site:douyin"` = `[]` | 看不到适配器租约的标签 | 判据是页面内 `location` / `readyState`；`getCurrentUrl()` 只回放上次 `goto` |

冷启动约 8s（含域守卫导航），暖标签 1.6~2.2s。

排查耗时：`OPENCLI_DY_DEBUG=1` 会把每阶段耗时打到 stderr（如 `ensureChatPage 0.17s / flow 7.6s`）。
改完/装完自检：`opencli adapter check douyin/{inbox,messages,group-announcements,group-members,comments,group-send}` 应 `errors:0`。

## 7. 已知局限

1. **冷启动**：无暖标签时仍付 7~40s 冷导航，那一次必然超 20s。
2. **`--limit` 可能拿不满**：消息窗口约 15 行、最多滚 5 轮；`--limit 200` 常只回 11~40 条，返回实际条数（`slice(-limit)`），不报错也不伪造。
3. **群成员只拿预算内滚到的**：`--limit 50` 能满；500 人群 `--limit 500` 拿不全，带 `truncated=true` 返回已拿到的行（设计内降级）。
4. **成员去重是降级链** `userId` → `secUid` → `名字+role`：三层全缺且同群同名同身份才会合并成一条。
5. **同一角色内顺序偶尔与面板不一致**（陈旧窗口先被采到），角色分组始终正确。
6. **群公告滚动合并未在真群验证**：现有群公告各 1~2 条，列表没溢出；溢出时靠 `truncated` 报。
7. `total=0`（标题解析不到）的路径未实测。
8. 公告正文只取文本：URL 不单独输出，换行折成空格。
9. 只读命令不发消息；唯一副作用是点开会话会标为已读。`group-send` 是唯一写命令。
10. 六条命令共用一个暖标签（并发打断 / 遮挡节流见 §5）。
11. **评论回复未启用**：`comment-reply` 在仓库 `wip/`，不进安装/卸载清单（用户决定评论只读，且提交路径从未真发验证）。
12. **子回复读不全**：只有平台内联的 1~3 条预览，专门的子回复接口返回空 body。
13. **偶发 `exit 1`「返回空 body（HTTP 200）」**：签名 hook 未就绪；命令内已等待 + 重试 1 次，两次仍失败如实报错（不把空数据当「没有评论」）。
14. **`videos` 的 `comment_count` 与 `comments` 的 `total` 会不一致**（缓存/删除），各自用即可，不要对账。
15. **摘要 state 边界（未修）**：作品 key 在、但 `seen_cids` 为空数组时，本次读到的评论会全判成新增（`hasBaseline` 只看 key）。

## 8. 回滚 / 卸载

改动全在覆盖层 `~/.opencli/clis/douyin/`，npm 包 `@jackwener/opencli` 一个字节没动：
- 新增 7 个文件：`im.js` + `inbox.js` + `messages.js` + `group-announcements.js` + `group-members.js` + `comments.js` + `group-send.js`。
- 用户层同名即覆盖，删文件即恢复原状。

**推荐：只删这 7 个文件**（保留 `hotlist.js` 等本地覆盖）：

```powershell
Remove-Item "$env:USERPROFILE\.opencli\clis\douyin\im.js","$env:USERPROFILE\.opencli\clis\douyin\inbox.js","$env:USERPROFILE\.opencli\clis\douyin\messages.js","$env:USERPROFILE\.opencli\clis\douyin\group-announcements.js","$env:USERPROFILE\.opencli\clis\douyin\group-members.js","$env:USERPROFILE\.opencli\clis\douyin\comments.js","$env:USERPROFILE\.opencli\clis\douyin\group-send.js"
```

**别用 `opencli adapter reset douyin`**：它删的是整个 `~/.opencli/clis/douyin/`（连 `hotlist.js` 等本地覆盖一起删），`--all` 更危险。

删除后验证：`opencli douyin --help` 不再列出这 6 条；`opencli list --site douyin` 回到包内 18 条。
注：`convention-audit` 只读包内 `cli-manifest.json`，**不会**因为这些命令变多/变少，这是设计如此。

## 9. 摘要（`node tools\digest.mjs`）

四段：`未读` / `群公告` / **`新评论`** / `健康`。参数：`--no-comments` 关段；`--comment-videos N` 最近 N 个作品（默认 3，1~10）；**`--comment-videos all`**（别名 `--all-comments`）覆盖全部作品；`--comment-limit M` 每作品 M 条（默认 20，1~50）；按 `cid` 去重，只报上次以来新增（状态文件 `tools\.digest-state.json`）；`--comment-videos all` 会**同时巡检零评论作品**（实测 19 个作品共 43s），默认的 `--comment-videos N` 模式仍跳过 `comment_count=0` 的；整体 180s 预算，超时即停并在健康段说明。

**全量覆盖怎么跑得动**：有 state 的走 `--stop-at-cid` 早停（通常一次请求），没 state 的只抓 5 条建基线，增量优先；单作品上限 **30s**（压到 15s 会误杀）。健康段每作品标 `早停@cid前8位` / `全量` / `建基线`，汇总「查了 N 个作品（M 增量 / K 建基线 / J 超时跳过）」。实测 **135s → 33s**，覆盖 **3 → 9** 个作品。

`## 新评论` 段（没读到 ≠ 没有）：

| 情况 | 输出 |
|---|---|
| 成功、0 新增 | `## 新评论（0）` + `（自上次运行以来没有新评论）` |
| 成功、有新增 | `## 新评论（N）` + 逐条列出 |
| 全部失败 | `## 新评论（读取失败）` + `（本次所有评论请求都失败，无法判断是否有新评论，见健康段）` |
| 部分失败 | 列出新增 + `（N 个作品读取失败，其余 N 个已检查；实际新增可能更多）` |

首次运行+全部失败、无 `aweme_id`、预算耗尽在首请求前 → 都报「读取失败」且**不建基线**；状态文件只在 ≥1 个 `comments` 成功时写；**退出码仍为 0**（只有 `inbox` 失败才非 0）。
