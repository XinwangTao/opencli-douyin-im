# opencli-douyin-im

最后更新：2026-12-12

给 [opencli](https://www.npmjs.com/package/@jackwener/opencli) 加 6 条抖音命令：5 条**只读** + 1 条**写**（`group-send` 群发/私信一条纯文本，默认 dry-run）。

实现方式是**用户覆盖层**（`~/.opencli/clis/douyin/`）：npm 包 `@jackwener/opencli` 一个字节没改，删掉 7 个文件即恢复原状。只读命令全程只点开/滚动，**不发消息**。

## 现在能干什么

| 命令 | 一句话 | 输出列 |
|---|---|---|
| `opencli douyin inbox` | 列会话：名字 / 最后一条 / 时间 / 未读数 / 群还是单聊 | `index,name,last_message,time,unread,type,truncated` |
| `opencli douyin messages <名\|index>` | 读某个会话最近 N 条 | `index,sender,text,kind` |
| `opencli douyin group-announcements <群>` | 读群公告 | `index,publisher,time,text,truncated` |
| `opencli douyin group-members <群>` | 读群成员 | `index,name,role,user_id,total,truncated` |
| `opencli douyin comments <视频ID\|链接>` | 读视频评论（分页翻完，可在已知 cid 处早停） | `index,cid,user,text,likes,replies,time,ip,pinned,author_digged,reply_preview,total,has_more,stopped_at_known,scanned` |
| `opencli douyin group-send <会话> <文本>` | 发一条纯文本（**write**，默认 dry-run） | `dry_run,sent,group,is_group,editor_found,button_found,button_enabled,editor_empty,chars,will_send,message_id,matched_position,text,elapsed_ms` |

- 5 条只读命令全部 `access:read`；`group-send` 是唯一的 `access:write`，不带 `--confirm` 绝不输入、绝不点发送。
- 只读命令的唯一副作用：**点开会话会把该会话标为已读**（平台行为，改不掉）。
- 登录态用你 Chrome 里 `www.douyin.com` 的会话，不额外存密码。
- **读评论不打开视频页**：评论接口只要求页面在 `douyin.com` 域且已加载，暖标签停在 `/chat` 就直接发请求，单条 **1.1~1.9s**（早期版本每次先导航视频页，光导航就 +6.7~7.2s；只有空白 / 异域标签才导航）。

## 30 秒上手

```powershell
pwsh scripts\install.ps1        # 把 7 个文件铺进 ~/.opencli/clis/douyin/
pwsh scripts\verify.ps1         # 自检 8 步：6 条浏览器命令 + adapter check + group-send dry-run（绝不发送）
opencli douyin inbox --unread   # 只看有未读的会话
```

`verify.ps1` 现在跑 **8 步**：`inbox` / `inbox --unread` / `messages` / `group-announcements` / `group-members` / `comments` 6 条浏览器命令 + `adapter check` + 最末的 `group-send` **dry-run**（不带 `--confirm`，不输入、不点发送；返回里一旦出现 `sent=true` 或 `dry_run≠true` 会判 FAIL 并醒目告警）。`-SkipGroupSend` 让它完全不碰 write 命令（该步记 SKIP），`-AwemeId <id>` 换评论视频（0 评论的视频该步判 **SKIP** 而不是 FAIL）。

输出长这样（示意，正文已截断）：

```
Index  Name      Last_message  Time   Unread  Type   Truncated
1      Pcb挂件   …             14:02  2       group  false
```

更省事的用法（细节看 `pwsh tools\dy.ps1 --help`）：

```powershell
pwsh tools\dy.ps1 unread            # 统一入口：inbox / unread / messages / notices / members / comments / digest / check / doctor，默认 table
pwsh tools\dy.ps1 members -Json     # 加 -Json 出纯 JSON，给脚本吃
pwsh tools\dy.ps1 comments 7717139893512926629 -Limit 20 -Json   # 读视频评论（-All 翻到底 / -WithReplies 带子回复预览）
node tools\digest.mjs               # 每日摘要：未读 + 公告 + 新评论，默认查最近 3 个作品，--comment-videos all 覆盖全部（参数见 docs/USAGE.md §9）
node tools\archive.mjs sync         # 评论存档到 tools\.archive\（按 cid 去重），之后 query / stats 离线查
node tools\bench.mjs run            # 性能基线：9 条只读用例串行跑，写 tools\bench-baseline.json
```

**第一次跑会慢**：没有暖标签时要付一次 `/chat` 冷导航，实测 **7~40s**，属正常；跑第二条起才是 3~8s。走 `tools\dy.ps1` 时撞上冷启动会**自动重试 1 次**（stderr 打一行 `[dy] 冷启动未在预算内就绪…`），所以通常你不用管；直接调 `opencli douyin` 则没有这层兜底，失败了再跑一次即可。

## ⚠️ 三个运行前提（照这个顺序怀疑，别先怀疑 bug）

1. **不能并发**：6 条命令共用同一个暖标签（`siteSession:'persistent'`，`site:douyin`）。两条同时跑会互相抢标签、互相打断。**串行跑没问题。**（`verify.ps1` 已按串行跑，并用 `~/.opencli/dy-im.lock` 加锁。）
2. **冷启动慢是正常的**：第一次 / 标签被关 / 重启后，要付一次 `/chat` 冷导航，实测 **7~40s**，那一次必然超过 20s 目标。
3. **后台标签被 Chrome 节流**：窗口被遮挡时单趟 `evaluate` 能到 26~70s，6 条命令会全部 `exit 75`。处置：先 `opencli douyin inbox --window foreground` 跑一次，把自动化窗口拉到前台，之后恢复正常。

> **桥接偶发断连会自动重试一次**：`verify.ps1` 遇到 `Detached while handling command` / `Promise was collected` / `detached_mid_command` / `browser disconnected` / `Extension disconnected`（且退出码非 0）会等 2s 原地重试 **1 次**，其它失败（如 `exit 66` 空结果、参数错）不重试；汇总表 `RTY` 列与末行 `retried=N` 会标出这次跑曾经不稳，别把它当成一次过。

## 命令速查

| 命令 | 语法 | 参数 / 默认 | 输出列 |
|---|---|---|---|
| 会话列表 | `opencli douyin inbox [--limit N] [--unread]` | `--limit` 默认 **20**，1~100；`--unread` 默认 false | `index,name,last_message,time,unread,type,truncated` |
| 读消息 | `opencli douyin messages <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 | `index,sender,text,kind` |
| 群公告 | `opencli douyin group-announcements <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 | `index,publisher,time,text,truncated` |
| 群成员 | `opencli douyin group-members <关键词\|index> [--limit N]` | `--limit` 默认 **50**，1~500 | `index,name,role,user_id,total,truncated` |
| 视频评论 | `opencli douyin comments <视频ID\|链接\|短链> [--limit N] [--all] [--stop-at-cid <cid>] [--with-replies]` | `--limit` 默认 **50**，1~500；`--all` 翻到 `has_more=0`；`--stop-at-cid` 早停（与 `--all` 互斥） | `index,cid,user,text,likes,replies,time,ip,pinned,author_digged,reply_preview,total,has_more,stopped_at_known,scanned` |
| 群发消息 | `opencli douyin group-send <关键词\|index> "<文本>" [--confirm] [--replace-draft]` | 文本 1~500 字符；`--confirm` 才真发，默认 dry-run | `dry_run,sent,…`（见「现在能干什么」表） |

公共开关：

- `-f table|json`：输出格式，脚本用 `json`。
- `--site-session ephemeral`：这次不用暖标签（退回一次性标签，冷导航更慢；群命令别用）。
- `--window foreground|background`：自动化窗口位置，默认 `background`。
- `<target>` 解析（后 3 条共用）：先会话名**精确**、再**子串**（忽略大小写、剥掉 `（2）` 角标）；都没命中且是纯数字才当 `inbox` 的 `index`（1 起）。

退出码、列语义、逐条排查手法见 [docs/USAGE.md](docs/USAGE.md)。

## 目录结构

```
opencli-douyin-im/
├─ src/douyin/   # 适配器源码：im.js（共享 helper）+ 6 条命令各一个文件
├─ scripts/      # install.ps1 铺进覆盖层、verify.ps1 串行验收、uninstall.ps1 只删这 7 个、sync-back.ps1 把装好的版本拉回仓库
├─ wip/          # 未启用的适配器（comment-reply.js）与未启用原因
├─ tools/        # dy.ps1（统一入口）、digest.mjs（摘要）、archive.mjs（评论存档检索）、bench.mjs（性能基线）等，不参与安装
├─ docs/         # 用户手册、技术底稿、调研与评审原稿
├─ package.json  # npm scripts：install / uninstall / verify
├─ README.md
└─ CHANGELOG.md
```

`src/douyin/` 里的 7 个文件由 `install.ps1` 复制到 `~/.opencli/clis/douyin/`，其它本地覆盖（`hotlist.js` 等）不会被碰；`tools/` 是给人用的，不进覆盖层。`wip/` 里的文件**不参与安装**。

## 已知局限

1. **冷启动 7~40s**：无暖标签时那一次必然超 20s，不是优化遗漏。`tools\dy.ps1` 会自动重试 1 次兜住；裸 `opencli douyin` 没有兜底。
2. **标签被遮挡就崩**：Chrome 会节流后台标签，6 条命令可能全部 `exit 75`；`--window foreground` 跑一次可拉回。
3. **`--limit` 可能拿不满**：消息窗口约 15 行、最多滚 5 轮，`--limit 200` 常只回 11~40 条；返回实际条数（`slice(-limit)`），不报错也**不伪造**。
4. **群成员只拿预算内滚到的**：`--limit 50` 能拿满；500 人群 `--limit 500` 实测 12 趟只到 ~109 人，带 `truncated=true` 返回已拿到的行（设计内降级）。
5. **去重键是降级链**：fiber `userId` → `secUid` → `name+role`。只有三层都取不到、且同群同名同身份，才会把两个人合并成一条（实测采样窗口内未出现）。
6. **同一角色内顺序偶尔与面板不一致**（陈旧窗口先被采到）；角色分组（群主→管理员→成员）始终正确。
7. **群公告滚动合并未在真群验证**：现有群公告各 1~2 条、列表没溢出；溢出时靠 `truncated` 报。
8. **`total=0`（面板标题解析不到）的路径未测**。
9. **正文只取文本**：公告里的 URL 不单独输出，换行折成空格。
10. **冷标签下群命令会失败**：`--site-session ephemeral` 实测出现面板 10s+ 不布局 → 群命令请用默认的 persistent 暖标签。
11. **「是群但面板没渲染」只重试一次**：两次都撞上仍 `exit 66`（诚实失败，不硬拖到 60s 强杀）。看到 66 时先看 hint 里有没有「已重试 N 次」。
12. **`convention-audit` 看不到用户层**：它只读包内 `cli-manifest.json`，命令数不会因为本覆盖层变多，这是设计如此。
13. **评论回复未启用**：`comment-reply` 已移入 `wip/`，不进安装/卸载清单；用户决定评论只读，且提交路径从未真发验证（技术底稿见 [wip/README.md](wip/README.md)）。
14. **子回复读不全**：只有平台内联的 1~3 条预览，专门的子回复接口返回空 body。
15. **偶发 `exit 1`「返回空 body（HTTP 200）」**：签名 hook 未就绪；命令内已等待 + 重试 1 次，两次仍失败如实报错（不把空数据当「没有评论」）。
16. **`videos` 的 `comment_count` 与 `comments` 的 `total` 会不一致**（缓存/删除），各自用即可，不要对账。
17. **摘要的 state 有个非常规边界（未修）**：某作品的 key 存在、但 `seen_cids` 是空数组时（`hasBaseline` 只看 key 在不在，不看数组内容），本次读到的评论会全被判成新增。正常跑不会出现。
18. **`-StopAtCid` 与 `-All` 互斥**：`tools\dy.ps1 comments` 也支持 `-StopAtCid <cid>`（等同裸命令的 `--stop-at-cid`），两者同时给会在 dy 层直接 exit 2，不会透传到底层报难懂的错误。

## 回滚 / 卸载

改动全在覆盖层 `~/.opencli/clis/douyin/`，npm 包没动。新增的 7 个文件：`im.js`（共享 helper，本身不是命令）+ `inbox.js` + `messages.js` + `group-announcements.js` + `group-members.js` + `comments.js` + `group-send.js`。

**更省事**：`pwsh scripts\uninstall.ps1 -DryRun` 先看要删什么，确认后去掉 `-DryRun`。它只删这 7 个文件，**默认保留被你手改过的副本**（`-Force` 才删）。

**或者手动只删这 7 个文件**（保留同目录下其它本地覆盖，比如 `hotlist.js`）：

```powershell
Remove-Item "$env:USERPROFILE\.opencli\clis\douyin\im.js","$env:USERPROFILE\.opencli\clis\douyin\inbox.js","$env:USERPROFILE\.opencli\clis\douyin\messages.js","$env:USERPROFILE\.opencli\clis\douyin\group-announcements.js","$env:USERPROFILE\.opencli\clis\douyin\group-members.js","$env:USERPROFILE\.opencli\clis\douyin\comments.js","$env:USERPROFILE\.opencli\clis\douyin\group-send.js"
```

验证：`opencli douyin --help` 不再列出这 6 条。

> ⚠️ **别用 `opencli adapter reset douyin` 收尾**。它删的是**整个** `~/.opencli/clis/douyin/` 目录，会连带删掉你原有的本地覆盖（`hotlist.js` 等）。`adapter reset --all` 删所有站点覆盖，更危险。

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/USAGE.md](docs/USAGE.md) | 用户手册：速查表、列语义、退出码、故障排查 |
| [docs/BENCH.md](docs/BENCH.md) | 性能基准工具 `tools/bench.mjs` 的用法、基线读数与判读规则 |
| [docs/ARCHIVE.md](docs/ARCHIVE.md) | 评论本地存档与检索 `tools/archive.mjs`（存档格式、query/stats） |
| [docs/DOM-NOTES.md](docs/DOM-NOTES.md) | 技术底稿：选择器、fiber 取 uid、去重链、时间预算（可复现事实 + 实测/未验证标记） |
| [docs/reviews/A-local-adapter.md](docs/reviews/A-local-adapter.md) | 本机 opencli·douyin 私信/群消息能力审计 |
| [docs/reviews/B-upstream-tooling.md](docs/reviews/B-upstream-tooling.md) | 上游版本与社区工具调研 |
| [docs/reviews/C-official-api.md](docs/reviews/C-official-api.md) | 抖音官方 API 能否读私信/群消息 |
| [docs/reviews/D-adapter-contract.md](docs/reviews/D-adapter-contract.md) | opencli 适配器契约（验目标尺） |
| [docs/reviews/F-review.md](docs/reviews/F-review.md) | 独立审查：3 major + 6 minor |
| [docs/reviews/G-group-dom.md](docs/reviews/G-group-dom.md) | 群公告 / 群成员 DOM 真机实测 |

变更历史见 [CHANGELOG.md](CHANGELOG.md)。
