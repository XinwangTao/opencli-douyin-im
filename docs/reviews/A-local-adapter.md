# 本机 opencli·douyin 私信/群消息能力审计

对象：`E:\APP\nodejs24\node_modules\@jackwener\opencli` v2.0.3 + 覆盖层 `~/.opencli/clis/`。全程只读（未改包内与 `~/.opencli/clis`，未发消息）。

## 结论

**B) 没有任何私信/会话/群消息入口，需要新增适配器。**

- 18 个 douyin 命令全在作品/合集/草稿/热点/搜索/发布/活动/账号域，与 IM 零交集。
- grep `私信|imapi|im.douyin|/api/im|session_list|conversation_list` 全包+用户层 → 抖音侧 0 命中。
- 落点：`~/.opencli/clis/douyin/inbox.js`（会话列表）+ `messages.js`（单会话），**无需 manifest**，不改包内代码；账号侧不阻塞（创作者中心已登录，见下）。

## 命令面证据

- `opencli douyin --help -f json` → `command_count: 18`：activities, collections, delete, detail, draft, drafts, hashtag, hotlist, location, login, profile, publish, search, stats, update, user-videos, videos, whoami。无 `messages`/`im`/`session`/`chat` 别名或隐藏 positional。
- `opencli list --site douyin` → `total: 18`；write 类全是 publish/delete/update/draft（发布域，非 IM）。
- grep `私信` 全包：仅 `clis/xianyu/{inbox,messages,reply}.js`、`README.zh-CN.md:334`、`skills/.../site-memory.md:194`（把私信列为高敏、禁存真实 response）。
- grep `imapi|im\.douyin|/api/im|webcast|message/list|session_list|conversation_list`：只有 midjourney 误命中 → 包内**没有**抖音 IM 接口线索。

## 会话 / 域名证据

- 实测 `OPENCLI_BROWSER_COMMAND_TIMEOUT=180 opencli douyin whoami -f json`（exit 0）：
  `{"ok":true,"data":{"id":"7694943210296722481","username":"The wang","followers":43,"logged_in":true,"site":"douyin"}}`
  默认 60s 会超时（`exitCode 75`）。
- `clis/douyin/auth.js`：只认 **creator.douyin.com** 域的 `sessionid|uid_tt|passport_csrf_token`，verify 打 `.../web/api/media/user/info/?aid=1128` → 拿的是**创作者中心**会话。
- 域名：15 个命令 `creator.douyin.com`；`detail`/`search`/`user-videos` 为 `www.douyin.com`。同一 Chrome profile 共享 cookie，故 creator 侧私信零新增登录；www 侧页面也能开，只是 domain 写 `www.douyin.com` 且 `navigateBefore:false` 自行 `goto`。
- `_shared/browser-fetch.js`：页面上下文 `fetch(credentials:'include')`，`a_bogus`/`msToken` 由站点 JS 自动签（`detail.js`：「从 Node 直打会被风控」）→ 对 IM 同样只能走页面内请求或 DOM。

## 扩展机制

- 发现顺序 `dist/src/main.js`：先 `discoverClis(BUILTIN_CLIS)` 再 `discoverClis(USER_CLIS)`，同名覆盖 → 用户层天然 override（`adapter status` 现显示 `_shared`、`douyin`）。
- **不需要 manifest**：用户目录无 `cli-manifest.json`，`discovery.js` 对 `~/.opencli/clis` 走 fs scan（`hotlist.js` 已验证）。
- 模块解析：`ensureUserCliCompatShims()` 自动写 `~/.opencli/package.json`（`type:module`）并建 `node_modules/@jackwener/opencli` 符号链接 → 可直接 `import { cli, Strategy } from '@jackwener/opencli/registry'` 与 `'./_shared/browser-fetch.js'`。
- 契约（`registry.d.ts`）：`cli({site,name,access,description,args,columns,strategy,browser:true,func(page,kwargs)})`；可选 `navigateBefore`、`siteSession`、`defaultWindowMode`、`defaultFormat`、`validateArgs`、`example`。`Strategy`：`PUBLIC|LOCAL|COOKIE|INTERCEPT|UI`。
- 脚手架/自检：`adapter init douyin/messages`、`adapter eject douyin`、`adapter check douyin/<cmd>`（实测 `{"ok":true,"errors":0}`）。`plugin create` 是插件体系（`plugin list` 为空），不需要。

## 可照抄的先例

| 先例 | 路径 | 值得抄的点 |
|---|---|---|
| 闲鱼私信家族 | `clis/xianyu/{inbox,messages,reply,im}.js` | 「会话列表+单会话+回复」；COOKIE + `navigateBefore:false` + `page.goto('.../im')` + `page.evaluate` 提 DOM；含 `requiresAuth`/`blocked` 与 `leafTexts` 兜底 |
| BOSS 聊天列表 | `clis/boss/chatlist.js` | 页面上下文打**内部接口** + `assertOk`，不靠 DOM 也能读会话列表 |
| 小红书通知 | `clis/xiaohongshu/notifications.js`、`clis/rednote/notifications.js` | 前者 `INTERCEPT` + `tap:{store:'notification',action:'getNotification',select:'data.message_list'}`；后者在拦截看不见请求时改读 Pinia store（snake/camel 兼容） |
| 用户层范式 | `~/.opencli/clis/douyin/hotlist.js` | 最小模板：只 import `cli`/`Strategy`/`browserFetch`，40 行 |

抖音站点内**没有**可照抄的 IM 实现，但上述两条路线都能直接搬进 douyin 目录。

## 最小方案与风险

1. **只读侦察**（不改码）：`opencli browser open https://creator.douyin.com --session im` → 点进「互动管理→私信」→ `opencli browser network --session im`（必要时 `--detail <RequestKey>`）。有 JSON 走 2，只有 DOM 走 3。
2. **接口路线**：新建 `~/.opencli/clis/douyin/inbox.js`，COOKIE + `domain:'creator.douyin.com'`，`func` 内 `browserFetch(page,'GET',<捕获 URL>)` 后 map 成 `rank/peer_name/last_msg/unread/time/url`，分页 `cursor`，`columns` 对齐 xianyu/inbox。
3. **DOM 路线**：照 `xianyu/im.js` 的 `buildExtractInboxEvaluate(limit)` 改 URL、选择器与 `requiresAuth|blocked` 文案。抖音类名是混淆串且随构建变动（`search.js` 记录过 `.ckopQfVu`），只能钉 `[data-e2e=...]` 与链接 shape。
4. **最大不确定性**（按风险）：
   - 私信接口很可能要 `a_bogus`/`msToken`/自定义 header，直接 synthesis 会 `status_code:0 + search_nil_type:"verify_check"`（`search.js` 已踩）→ 只能退 DOM 或 `INTERCEPT`。
   - 创作者中心私信可能「仅 APP 可看」或触发风控（`xianyu` 的 `blocked` 分支即为此）。
   - **粉丝群/群聊**大概率 web 无入口，只在 APP；若确认，群聊最多做到「列会话」。
   - 默认 60s 浏览器超时（`whoami` 已撞 `exitCode 75`），长列表需 `--site-session persistent` + 提 `OPENCLI_BROWSER_COMMAND_TIMEOUT`。
   - 写操作（回复私信）未评估，需先有只读链路再谈 `access:'write'`。
