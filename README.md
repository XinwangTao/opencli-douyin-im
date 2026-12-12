# opencli-douyin-im

[![ci](https://github.com/XinwangTao/opencli-douyin-im/actions/workflows/ci.yml/badge.svg)](https://github.com/XinwangTao/opencli-douyin-im/actions/workflows/ci.yml) · MIT · 最后更新 2026-12-12

**给 [opencli](https://www.npmjs.com/package/@jackwener/opencli) 用的抖音 IM 只读适配器**——把网页端的私信、群公告、群成员、视频评论变成可脚本化的 CLI 输出（表格 / JSON）；零运行时依赖。

6 条命令：5 条**只读** + 1 条**写**（`group-send` 群发/私信一条纯文本，默认 dry-run）。实现方式是**用户覆盖层**（`~/.opencli/clis/douyin/`）：npm 包 `@jackwener/opencli` 一个字节没改，删掉 7 个文件即恢复原状。只读命令全程只点开/滚动，**不发消息**。

**快速导航**

| 你想… | 从这开始 |
|---|---|
| 只想用起来 | [30 秒上手](#30-秒上手) |
| 想懂原理 | [docs/DOM-NOTES.md](docs/DOM-NOTES.md) |
| 遇到问题 | [故障排查](docs/USAGE.md) |
| 想贡献 | [CONTRIBUTING.md](CONTRIBUTING.md) |

**目录**

1. [它能回答什么问题](#它能回答什么问题)
2. [30 秒上手](#30-秒上手)
3. [现在能干什么](#现在能干什么)
4. [命令速查](#命令速查)
5. [三个运行前提](#三个运行前提)
6. [已知局限](#已知局限)
7. [回滚 / 卸载](#回滚--卸载)
8. [文档索引](#文档索引)

## 它能回答什么问题

| 问题 | 命令 |
|---|---|
| 我发了一批视频，过去一周谁在评论区说了什么？ | `archive query --days 7`（先 `archive sync`） |
| 今天有没有新评论 / 新私信 / 群公告？ | `digest`（`pwsh tools\dy.ps1 digest`） |
| 评论区一共多少人提到某个词？ | `comments --all` + `archive query --text 关键词` |
| 这条命令为什么慢 / 快，有没有退化？ | `node tools\bench.mjs run` |

## 30 秒上手

```powershell
pwsh scripts\install.ps1        # 把 7 个文件铺进 ~/.opencli/clis/douyin/
pwsh scripts\verify.ps1 -Group "<你的群名>"   # 自检 8 步：6 条浏览器命令 + adapter check + group-send dry-run（绝不发送）
opencli douyin inbox --unread   # 只看有未读的会话
```

`verify.ps1` 跑 **8 步**：`inbox` / `inbox --unread` / `messages` / `group-announcements` / `group-members` / `comments` + `adapter check` + 最末 `group-send` **dry-run**（不带 `--confirm`，不输入、不点发送；出现 `sent=true` 或 `dry_run≠true` 判 FAIL 并告警）。`-SkipGroupSend` 完全不碰 write 命令（记 SKIP），`-AwemeId <id>` 换评论视频（不给默认 **SKIP** 该步，0 评论也判 SKIP 而非 FAIL）。`-Group` 是必填的，不给会直接 exit 2。

输出长这样（示意，正文已截断）：

```
Index  Name    Last_message  Time   Unread  Type   Truncated
1      示例群  …             14:02  2       group  false
```

更省事的用法（细节看 `pwsh tools\dy.ps1 --help`）：

```powershell
pwsh tools\dy.ps1 unread            # 统一入口：inbox/unread/messages/notices/members/comments/digest/check/doctor
pwsh tools\dy.ps1 members -Json     # 加 -Json 出纯 JSON，给脚本吃
pwsh tools\dy.ps1 comments <视频ID> -Limit 20 -Json   # 读视频评论（-All 翻到底 / -WithReplies 带子回复预览）
node tools\digest.mjs               # 每日摘要：未读 + 公告 + 新评论，默认最近 3 个作品，--comment-videos all 覆盖全部（见 docs/USAGE.md §9）
node tools\archive.mjs sync         # 评论存档到 tools\.archive\（按 cid 去重），之后 query / stats 离线查
node tools\bench.mjs run            # 性能基线：9 条只读用例串行跑，写 tools\bench-baseline.json
```

**第一次跑会慢**：没有暖标签时要付一次 `/chat` 冷导航，实测 **7~40s**，属正常；跑第二条起才是 3~8s。走 `tools\dy.ps1` 时撞上冷启动会**自动重试 1 次**（stderr 打一行 `[dy] 冷启动未在预算内就绪…`），通常不用管；直接调 `opencli douyin` 没有这层兜底，失败再跑一次即可。

## 前置条件

- **opencli 2.0.3+**（`npm i -g @jackwener/opencli`），且 `opencli adapter check douyin` 通过。
- **Chrome 已登录 `www.douyin.com`**——登录态复用浏览器，本仓库不存任何凭据。
- **Node 18+**：`tools/` 下的 `.mjs` 工具需要。
- **PowerShell 7**（`pwsh`）：`scripts/` 下的 `.ps1` 需要，Windows 自带 5.1 语法不够用。
- 6 条命令共用**同一个暖标签**，必须串行（见下）。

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
- **读评论不打开视频页**：评论接口只要求页面在 `douyin.com` 域且已加载，暖标签停在 `/chat` 就直接发请求，单条 **1.1~1.9s**（早期版本每次先导航视频页，光导航就 +6.7~7.2s；只有空白 / 异域标签才导航）。

## 命令速查

| 命令 | 语法 | 参数 / 默认 |
|---|---|---|
| 会话列表 | `opencli douyin inbox [--limit N] [--unread]` | `--limit` 默认 **20**，1~100；`--unread` 默认 false |
| 读消息 | `opencli douyin messages <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 |
| 群公告 | `opencli douyin group-announcements <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 |
| 群成员 | `opencli douyin group-members <关键词\|index> [--limit N]` | `--limit` 默认 **50**，1~500 |
| 视频评论 | `opencli douyin comments <视频ID\|链接\|短链> [--limit N] [--all] [--stop-at-cid <cid>] [--with-replies]` | `--limit` 默认 **50**，1~500；`--all` 翻到 `has_more=0`；`--stop-at-cid` 早停（与 `--all` 互斥） |
| 群发消息 | `opencli douyin group-send <关键词\|index> "<文本>" [--confirm] [--replace-draft]` | 文本 1~500 字符；`--confirm` 才真发，默认 dry-run |

公共开关：

- `-f table|json`：输出格式，脚本用 `json`。
- `--site-session ephemeral`：这次不用暖标签（退回一次性标签，冷导航更慢；群命令别用）。
- `--window foreground|background`：自动化窗口位置，默认 `background`。
- `<target>` 解析（后 3 条共用）：先会话名**精确**、再**子串**（忽略大小写、剥掉 `（2）` 角标）；都没命中且是纯数字才当 `inbox` 的 `index`（1 起）。

退出码、输出列语义、逐条排查手法见 [docs/USAGE.md](docs/USAGE.md)。

## 三个运行前提

> ⚠️ 照这个顺序怀疑，别先怀疑 bug。

1. **不能并发**：6 条命令共用一个暖标签（`siteSession:'persistent'`，`site:douyin`），同时跑会互相抢标签、互相打断；**串行没问题**（`verify.ps1` 已串行，并用 `~/.opencli/dy-im.lock` 加锁）。
2. **冷启动慢正常**：首次 / 标签被关 / 重启后要付一次 `/chat` 冷导航，实测 **7~40s**，必然超 20s 目标。
3. **后台标签被 Chrome 节流**：窗口被遮挡时单趟 `evaluate` 到 26~70s，6 条命令会全部 `exit 75`；先 `opencli douyin inbox --window foreground` 跑一次把窗口拉到前台。

> **桥接偶发断连会自动重试一次**：`verify.ps1` 遇到 `Detached while handling command` / `Promise was collected` / `detached_mid_command` / `browser disconnected` / `Extension disconnected`（且退出码非 0）会等 2s 原地重试 **1 次**；其它失败（`exit 66` 空结果、参数错）不重试。汇总表 `RTY` 列与末行 `retried=N` 会标出这次跑曾经不稳，别当成一次过。

## 目录结构

```
opencli-douyin-im/
├─ src/douyin/ # 适配器源码：im.js（共享 helper）+ 6 条命令各一个文件
├─ scripts/ # install / verify / uninstall / sync-back 四个 ps1
├─ wip/ # 未启用的适配器（comment-reply.js）与原因
├─ tools/ # dy.ps1、digest.mjs、archive.mjs、bench.mjs 等，不参与安装
├─ docs/ # 用户手册、技术底稿、调研与评审原稿
├─ package.json # npm scripts：install / uninstall / verify
├─ README.md
└─ CHANGELOG.md
```

`src/douyin/` 里 7 个文件由 `install.ps1` 复制到 `~/.opencli/clis/douyin/`，其它本地覆盖（`hotlist.js` 等）不会被碰；`tools/` 是给人用的，不进覆盖层。`wip/` 里的文件**不参与安装**。

## 已知局限

1. **冷启动 7~40s**：无暖标签那一次必超 20s，不是优化遗漏。`tools\dy.ps1` 自动重试 1 次兜住；裸 `opencli douyin` 没有兜底。
2. **标签被遮挡就崩**：Chrome 节流后台标签，6 条命令可能全部 `exit 75`；`--window foreground` 跑一次可拉回。
3. **`--limit` 可能拿不满**：消息窗口约 15 行、最多滚 5 轮，`--limit 200` 常只回 11~40 条；返回实际条数（`slice(-limit)`），不报错也**不伪造**。
4. **群成员只拿预算内滚到的**：`--limit 50` 能拿满；500 人群 `--limit 500` 实测 12 趟只到 ~109 人，带 `truncated=true` 返回已拿到的行（设计内降级）。
5. **去重键是降级链**：fiber `userId` → `secUid` → `name+role`。三层都取不到、且同群同名同身份才会把两个人合并成一条（采样窗口内未出现）。
6. **同一角色内顺序偶尔与面板不一致**（陈旧窗口先被采到）；角色分组（群主→管理员→成员）正确。
7. **群公告滚动合并未在真群验证**：现有群公告各 1~2 条、列表没溢出；溢出时靠 `truncated` 报。
8. **`total=0`（面板标题解析不到）的路径未测**。
9. **正文只取文本**：公告里的 URL 不单独输出，换行折成空格。
10. **冷标签下群命令会失败**：`--site-session ephemeral` 实测面板 10s+ 不布局 → 群命令请用默认 persistent 暖标签。
11. **「是群但面板没渲染」只重试一次**：两次都撞上仍 `exit 66`（诚实失败，不硬拖到 60s 强杀）。见 66 时先看 hint 有没有「已重试 N 次」。
12. **`convention-audit` 看不到用户层**：只读包内 `cli-manifest.json`，命令数不因本覆盖层变多。
13. **评论回复未启用**：`comment-reply` 已移入 `wip/`，不进安装/卸载清单；提交路径从未真发验证（见 [wip/README.md](wip/README.md)）。
14. **子回复读不全**：只有平台内联的 1~3 条预览，专门的子回复接口返回空 body。
15. **偶发 `exit 1`「返回空 body（HTTP 200）」**：签名 hook 未就绪；命令内等待 + 重试 1 次，仍失败如实报错（不把空数据当「没有评论」）。
16. **`videos` 的 `comment_count` 与 `comments` 的 `total` 会不一致**（缓存/删除），各自用即可，不要对账。
17. **摘要 state 有个非常规边界（未修）**：作品 key 存在但 `seen_cids` 是空数组时（`hasBaseline` 只看 key 在不在），本次评论会全被判成新增；正常跑不会出现。
18. **`-StopAtCid` 与 `-All` 互斥**：`tools\dy.ps1 comments` 也支持 `-StopAtCid <cid>`，两者同给会在 dy 层直接 exit 2，不透传到底层报难懂的错误。

## 为什么不用官方 API

抖音开放平台 OpenAPI **没有读取私信 / 群消息 / 群公告 / 评论列表**的能力（详见 [docs/reviews/C-official-api.md](docs/reviews/C-official-api.md) 的实测结论），只有发布类接口。因此本项目走浏览器自动化复用你已登录的网页端会话——这也是它只用只读命令的原因。

## 免责声明

- 本项目**仅供个人账号的只读数据导出与研究**使用。
- 依赖抖音网页端 DOM 与私有接口，**平台改版即失效**。
- 高频调用**可能触发风控**（限流、验证码、临时封禁），请自行控制频率。
- **不上传任何账号凭据**：登录态复用你本机 Chrome 的会话。
- 使用者需自行确认行为符合平台服务条款与当地法律；**作者不对使用后果负责**。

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
| [docs/AUTOPOST.md](docs/AUTOPOST.md) | 自动发送队列 `tools/autopost.mjs`，默认 dry-run |
| [docs/DOM-NOTES.md](docs/DOM-NOTES.md) | 技术底稿：选择器、fiber 取 uid、去重链、时间预算（可复现事实 + 实测/未验证标记） |
| [docs/reviews/](docs/reviews/) | 能力审计、上游调研、官方 API 结论、适配器契约、独立审查、群 DOM 实测 |
| [docs/INTRO-zh.md](docs/INTRO-zh.md) | 中文介绍（可直接转发） |
| [docs/RELEASE-0.8.0.md](docs/RELEASE-0.8.0.md) | 0.8.0 发布说明（英文） |

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题走 [SECURITY.md](SECURITY.md)，**不要**开 public issue。

变更历史见 [CHANGELOG.md](CHANGELOG.md)。[MIT](LICENSE)
