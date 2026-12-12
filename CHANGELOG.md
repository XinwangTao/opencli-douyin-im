# CHANGELOG

最后更新：2026-12-12

倒序。版本从 `0.1.0` 起；同一天内按修复轮次递增。

## 0.7.0 — 2026-12-12（评论快 7 倍 + 全量覆盖 + 存档 / 基线工具）

- 改：`comments` 单条 **8~19s → 1.1~1.9s**。**根因不是翻页，是每条命令都 `page.goto('/video/<id>')` 打开视频页**：实测这次导航就要 **6774 / 7151ms**（约占一次早停读的 70%），而评论接口只要求「页面在 `douyin.com` 域且已登录」——签名 fetch 是同源请求，视频页本身毫无用处。改法：删掉 `openVideoPage()`，暖标签停在任意已加载的 douyin 文档上就原地发请求；只有空白页 / 异域（冷路径）才导航，那时落到视频页仍是最佳落点。域守卫与「空 body = 签名未就绪」判定都保留。
- 增：`comments --stop-at-cid <cid>` 早停。评论默认时间倒序，翻到该 cid 立即停止，**不返回它、也不返回更早的**（返回的就是「比它新的」增量）。新增两列 `stopped_at_known`（是否命中早停）与 `scanned`（本次实际扫过多少条，含命中那条）；命中时 `has_more=false`——增量已读全，不算截断。与 `--all` 语义冲突，同时给报 `ArgumentError`（exit 2）。
- 改：`digest` 支持全量覆盖作品，不再只盯最近 3 个：`--comment-videos all`（别名 `--all-comments`）。有 state 的作品走早停（通常一次请求），没 state 的只抓 5 条建基线，**增量优先**；单作品上限 30s（实测 15s 会误杀）。健康段每个作品标 `早停@cid前8位 / 全量 / 建基线`，汇总行「查了 N 个作品（M 个增量 / K 个建基线 / J 个超时跳过）」。实测 `--comment-videos all`：**135s → 33s**，覆盖 **3 → 9** 个作品（全部有评论的作品）。
- 增：`tools/archive.mjs` 评论本地存档 + 检索（`sync` / `query` / `stats`）。`tools/.archive/comments-YYYY-MM.jsonl` 按月分文件，按 `cid` **跨文件全局去重**，只追加；目录已 gitignore。实测 sync 2 个作品：新增 22 条 / 42.7s；紧接再跑：新增 0、跳过 22 / 25.7s。
- 增：`tools/bench.mjs` 性能基线（`run` / `show` / `diff`）。9 条只读用例、默认 2 轮、严格串行；开跑前后探测并发 `opencli` 进程，JSON 记 `environment`（clean / contended）与 `transient_failures`；`--skip-comments` 只测不涉 comments 的 6 条，`--contended` 手工标脏。干净基线（3 轮、已预热）：`inbox` 2916/2989/3001ms、`inbox --unread` 4989/4993/5017、`messages(示例群)` 7712/8267/9045、`group-announcements` 995/1948/2035、`group-members(limit 5)` 2008/3000/3001、`videos(limit 5)` 5428/5706/6680、`comments --limit 10` 1102/1793（前 6 条在 `tools/bench-baseline.json` 里；comments 一条来自另一次带 comments 的跑，当前落盘基线是 `skip_comments` 的 6 条）。
- 记：**已知边界（未修）**——digest 的 state 里作品 key 存在、但 `seen_cids` 是空数组时（`hasBaseline` 只看 key 在不在，不看数组内容），该作品本次读到的评论会全被判成新增。属非常规状态，正常跑不会出现。

## 0.6.1 — 2026-12-12（域守卫 + 摘要不再把没读到说成没有）

- 修：`comments` 新增**域守卫**——发请求前先确认页面确实在 `douyin.com` 域，不在就主动导航过去。修的是暖标签停在别的域时相对 URL 的 fetch 抛 `Failed to fetch`、旧版误报成「签名未补齐」的真 bug。
- 修：错误文案现在能区分三种——页面域不对（「页面不在 douyin.com 域（当前 <url>），已尝试导航但仍不对」）/ fetch 抛异常（「请求失败：<原始错误>；页面域 <host>，readyState <state>」）/ HTTP 200 但空 body（仍是「签名未补齐」，这个判断是对的）。
- 修：摘要不再「把没读到说成没有」。`## 新评论` 四种形态：全部成功、0 新增 → `## 新评论（0）` +「（自上次运行以来没有新评论）」；全部成功、有新增 → 逐条列出；**全部失败** → `## 新评论（读取失败）` +「（本次所有评论请求都失败，无法判断是否有新评论，见健康段）」；**部分失败** → 正常列出新增 +「（N 个作品读取失败，其余 N 个已检查；实际新增可能更多）」。
- 修：首次运行 + 全部失败 → 报「读取失败」，**不建基线**（只有至少成功一个视频才建）；状态文件只在至少 1 个 `comments` 成功时才写（避免丢基线）；`videos` 一个 `aweme_id` 都拿不到、或预算耗尽发生在首个请求之前 → 同样报「读取失败」，不再报 0。**退出码仍为 0**（摘要本身生成成功，具体失败看健康段与上面那段文字）。
- 记：**排查陷阱**——不要用 `opencli browser tab list --session "site:douyin"` 返回 `[]` 判断「暖标签不存在」，它看不到适配器租约的标签，`[]` 是误导；`page.getCurrentUrl()` 回放的也只是上次 `goto` 的目标 URL（opencli 缓存），不能校验当前真实域。真判据是页面内 `location` / `readyState`。
- 实测：冷启动首跑（含域守卫导航）约 8s；暖标签下 1.6~2.2s。

## 0.6.0 — 2026-12-12（评论入口 + 验收 8 步 + 摘要新评论）

- 增：`comments` 进 `tools\dy.ps1`：`comments <视频id或URL> [-Limit N] [-All] [-WithReplies] [-Json]`（命令本体 0.5.0 已上线，本轮补入口）。
- 增：`comments` 进 `scripts\verify.ps1`，验收由 7 步扩到 **8 步**：6 条浏览器命令（`inbox` / `inbox --unread` / `messages` / `group-announcements` / `group-members` / `comments`）+ `adapter check` + 末尾 `group-send` **dry-run**。返回里一旦出现 `sent=true` 或 `dry_run≠true` 判 FAIL 并醒目告警；`-SkipGroupSend` 让该步记 SKIP，`-AwemeId <id>` 换评论视频（0 评论判 SKIP 不判 FAIL）。
- 修：`comments` 偶发 `exit 1`「返回空 body（HTTP 200）」——抖音签名 hook 未就绪时的表现。命令内部等待 + **重试 1 次**；连续两次仍失败就如实报错，**不会把空数据当成「没有评论」**。
- 增：`tools\digest.mjs` 摘要从三段变四段：`未读` / `群公告` / **`新评论`** / `健康`。新参数 `--no-comments`（关闭该段）、`--comment-videos N`（默认 3，1~10）、`--comment-limit M`（默认 20，1~50）。按评论 `cid` 去重，只报上次运行以来新增的（状态文件 `tools\.digest-state.json`）；跳过 `comment_count=0` 的作品；整体 180s 预算，超时停止并在健康段说明。`## 新评论` 按「到底读到没有」分四种形态（0 新增 / 有新增 / 全部失败 / 部分失败），详见 0.6.1。
- 记：`comment-reply` 仍在 `wip/`，**未启用**（评论只读不变）。
- 改：`README.md` / `docs\USAGE.md` 补评论列语义、退出码与三条已知局限（子回复读不全 / 偶发空 body / `comment_count` 与 `total` 不一致）。

## 0.5.0 — 2026-12-12（读评论 + 群发 + 回复移出 + 清单修补）

- 增：`opencli douyin comments <视频ID|链接|短链> [--limit N] [--all] [--with-replies]`（只读）。在已登录页面内调签名接口、分页翻完；`--limit` 默认 50（1~500），`--all` 翻到 `has_more=0`；输出 `index,cid,user,text,likes,replies,time,ip,pinned,author_digged,reply_preview,total,has_more`，`-f table` 可用。
- 增：`opencli douyin group-send <关键词|index> "<文本>" [--confirm]`（write，本仓库唯一写命令）。默认 dry-run：只做只读检查（输入框/发送键/字数），不输入、不点发送；`--confirm` 一次只发一条、不自动重试。已在真实场景验证发过 1 条。
- 移：`comment-reply` 从 `src/douyin/` 移入 `wip/`，**未启用**（用户决定评论只读；且提交路径从未真发验证，只验到 dry-run + 输入可用）。`wip/README.md` 留下重做必读的实测结论：评论区是 Draft.js、`execCommand('insertText')` 会双写且残留裸文本节点、只能走 CDP `Input.insertText`、提交键无 `disabled`（空态 `display:none`+0×0 / 非空 `display:block`+36×36+class `jfGCpJo0`）、评论项无 id 靠「昵称+正文」反查。
- 修：`scripts/_common.ps1` 清单遗漏 —— `comments.js` / `group-send.js` 之前没被 install/uninstall 管理，`verify.ps1` 的对齐检查也漏。`$script:DyImAdapterFiles` 5→7、`$script:DyImBrowserCommands` 4→6，两者都**不含** `comment-reply`。
- 改：`README.md` / `docs/USAGE.md` 同步为 6 条命令 / 7 个文件，并补「评论回复未启用，源码在 `wip/`」。

## 0.4.0 — 2026-12-11（项目化 + 冷启动兜底）

- 增：独立仓库 `opencli-douyin-im`。`src/douyin/` 固化 5 个适配器；`scripts/` 提供 install / uninstall / verify / sync-back；`tools/` 提供 `dy.ps1` 统一入口与 `digest.mjs` 每日摘要；`docs/` 收 README 之外的手册、技术底稿与 6 篇探证原稿。
- 增：跨脚本共享串行锁 `~/.opencli/dy-im.lock`（install/uninstall 不加锁，verify 与所有浏览器命令加锁；180s 轮询，>300s 判 stale）。
- 修：**冷启动必然失败一次**。暖标签缺失时 `/chat` 冷导航要 7~64s，适配器 25s 预算内必然 `exit 66`（实测 `ensureChatPage 已用 29029ms`、`64069ms`）。`dy.ps1` 与 `digest.mjs` 第一步现在做**窄判定重试 1 次**：`exitCode==66` 且 hint 含 `ensureChatPage` / `页面在时间预算内没准备好` / `冷导航`。
  - `unread` 的「66 = 没有未读」只在**非冷启动特征**时生效，否则会吞掉真实失败。
  - 最多 2 次调用，重试在锁内原地进行。
- 实测：`opencli browser close --session site:douyin` 强制冷标签后，`dy.ps1 members Pcb -Limit 3 -Json` → 打一行重试提示后 `exit 0` 返回 3 行。

## 0.3.1 — 2026-12-11（修复轮 5：假阴性）

- 修：**「是群但面板没渲染」不再被说成「不是群」**。右侧 tab 条在 DOM 里但布局为 0×0 时，旧代码走 `not-group` → `exit 2`；现在分离为 `panel-not-rendered` → `exit 66`，hint 明写「是群聊，这是渲染/时序问题」。
- 修：**等面板 0ms 的假阴性**。冷导航把 25s 预算吃光后 `remainingMs` 为 0，所有等待立即返回 → 直接 `member-overview-missing`。flow 预算加地板，拿不到预算时报 `stage=flow-budget`（「不是群的问题」）。
- 增：失败时的**有界重试 1 次**（剩余 ≥3s，或硬余量 ≥6s），先「聊天→设置」弹跳重挂载；仍失败才 `exit 66`，不硬拖到 60s 强杀。
- 增：hint 必带 stage / reason / 已重试次数 / 暖标签是否复用 + 导航前 URL / tab 条三态 / 页面文字。
- 实测：background `--limit 3` ×5 全 0（2.1~6.5s）；foreground ×3 全 0（2.2~7.0s）。

## 0.3.0 — 2026-12-11（修复轮 4：成员精确去重）

- 增：`group-members` 新增 `user_id` 列（`role` 之后、`total` 之前），从 React fiber 的 `participant.userId` 读。
- 改：去重键由 `name+role` 改为降级链 **`userId` → `secUid` → `name+role`**；`user_id` 列只放 `userId`，**不拿 `secUid` 冒充**（取不到就是空串）。
- 修：fiber 取法实测为「行元素本身 + `__reactFiber$… → .return → .return.memoizedProps.participant`」，即 **depth 2**；实现上不写死，试 via 0~2 × depth 0~7。
- 修：`--limit 500` 的时间口子——首趟已用满滚动趟预算且已拿到 ≥10 行时不再重挂载（25.9s → 16.1s，行数 100 → 109）。
- 实测：`group-members Pcb` 50 行 8.7~10.0s，50/50 行有 `user_id`，`total=500`、`truncated=true`；连跑 2 次 uid 集合完全相同；`38 人的群` `truncated=false`。

## 0.2.2 — 2026-12-11（修复轮 3：超时 + 静默不全）

- 改：4 条命令统一 `siteSession:'persistent'`，共用暖标签 `site:douyin`，省掉每次 `/chat` 冷导航（7~40s）；`--site-session ephemeral` 可退回一次性标签。
- 改：群命令把「点会话→等切换→点 tab→等面板→抽取」合成**一趟** `evaluate`，减少扩展往返。
- 增：`group-members` 新增 `total`（面板标题 `群成员(500)`）与 `truncated`（`collected < total`），修「500 人群只回 4 行却 `truncated=false`」的静默不全。
- 增：`group-announcements` 也加 `truncated`（`cardsInDom > items.length`）。
- 修：复用暖标签时旧群面板还在 DOM 里，`total` 会读成别的群的人数（实测 914）；现在只认**有布局**的那一个面板/标题/卡片。
- 修：会话列表采集前先 `scrollTop=0`，否则暖标签停在底部会漏掉最上面的会话（顺带修好 `messages "Pcb"` 找不到）。
- 增：`OPENCLI_DY_DEBUG=1` 打每阶段耗时；`guardBudget()` 在导航/列表阶段超预算时直接 66，避免拖到 75。
- 实测：`group-members Pcb` 50 行 8.4~10.3s；`group-announcements Pcb` 2 条 2.7~3.3s；`inbox --unread` 3.8s。

## 0.2.1 — 2026-12-11（修复轮 2：静默截断 + 滚动方向）

- 修：**会话列表静默截断**。列表是真虚拟滚动（只挂约 11 行），改为向上找 `overflow-y` 且 `scrollHeight > clientHeight+20` 的祖先当滚动容器，每轮 `scrollTop += clientHeight` + dispatch scroll + 等 700ms，最多 3 轮，按会话名去重累积；新增 `truncated` 列（`false` = 已翻到底）。
- 修：**消息滚动方向反了**。消息区是 `column-reverse`，更早历史在**负** scrollTop（实测 `[-6716, 1]`）；旧代码写正值被夹到 1px，等于没滚。改 `scrollTop = before - clientHeight`，`after === before` 立即 break。
- 修：旧页合并改「最长重叠 prepend」，不再把连发的两条 `OK` 误合。
- 修：登录态只在「一行都没采到」时才用整页 body 兜底，私信正文里的「立即登录」不再误判成 `exit 77`。
- 修：纯数字 target 先按名字精确→子串匹配，都匹配不到才回退 index；index 越界改抛 `ArgumentError`（`exit 2`）。
- 实测：`inbox --limit 50 -f json` 11 行 → 14 行；`messages "Pcb" --limit 40` 15 行 → 40 行。

## 0.2.0 — 2026-12-11（群命令 + `--unread`）

- 新增 `opencli douyin group-announcements <关键词|index> [--limit N]`（默认 20，1~200），输出 `index,publisher,time,text,truncated`。
- 新增 `opencli douyin group-members <关键词|index> [--limit N]`（默认 50，1~500），输出 `index,name,role,user_id,total,truncated`。
- 新增 `opencli douyin inbox --unread`：只留有未读的会话；过滤后为空 → `exit 66`，hint 说明已采集条数与 `truncated`（未读可能在未加载部分）。
- 改：`<target>` 解析抽到 `im.js` 的 `resolveConversationRow()`，`messages` / 两条群命令共用一份。
- 改：非群目标（1:1 私信 / 右侧无 tab 条）→ `exit 2` + 可用群名；未登录 → `77`；面板空 → `66` 带上下文。

## 0.1.0 — 2026-12-11（建项目）

- 新增 `opencli douyin inbox [--limit N]`（默认 20，1~100），输出 `index,name,last_message,time,unread,type,truncated`。
- 新增 `opencli douyin messages <关键词|index> [--limit N]`（默认 20，1~200），输出 `index,sender,text,kind`。
- 实现方式：用户覆盖层 `~/.opencli/clis/douyin/`（`im.js` 共享 helper + 命令各一文件），**不改 npm 包**；删文件即恢复。
- 4 条命令均 `access:read`：只点开/滚动，不发消息；唯一副作用是点开会话会把该会话标为已读。

## 0.8.0 — 2026-12-12（零评论巡检 + 开源就绪）

- 增：`digest --comment-videos all` 现在**同时巡检零评论作品**。实测旧版 29.8s（9 个零评论作品被跳过）→ 新版 43.0s（19 个全覆盖），仍在 180s 预算内，因此选全量巡检而非轮换。健康段新增「零评论作品巡检：查了 N 个，发现 M 个有新评论」。默认的 `--comment-videos N` 模式仍跳过零评论作品。
- 修：**基线丢失不再重报**。状态里 key 存在但 `seen_cids` 为空时，旧版会把该作品评论全部当成新增重报；现在用 `baselined` 标记区分「已建基线」与「基线丢失」，后者只提示不重报。
- 增：`archive query --export csv`（RFC4180 转义 + UTF-8 BOM，Excel 直接打开不乱码）与 `--export md`；`archive` 接进 `tools\dy.ps1`（`sync` 拿锁，`query`/`stats` 本地操作）。
- 增：开源就绪——`LICENSE`(MIT)、`CONTRIBUTING.md`、`SECURITY.md`、`.editorconfig`、GitHub issue 模板；README 加「它能回答什么问题」「前置条件」「免责声明」「为什么不用官方 API」。
- 改：**全仓库脱敏**。真实视频 ID、群名、账号昵称、成员 ID/secUid、评论正文全部替换为示例值；`scripts\verify.ps1` 的 `-Group`/`-AwemeId` 默认值改为空（不传则 exit 2 / 该步 SKIP），`tools\bench.mjs` 的默认群名改为占位值。
