# 抖音私信/群消息：上游版本与社区工具调研

采样 2026-12-11。本机 opencli = 2.0.3（全局 `E:\APP\nodejs24\node_modules\@jackwener\opencli`）。

## 结论

1. **升级 2.1.0 读不到私信/群消息 —— 不能。** 2.1.0 已是 npm `latest`（2026-12-09），其 `clis/douyin` 与 2.0.3 **逐字节相同**（29 个文件、0 处改动）；17 个命令无一条与 messages/im/chat/群 相关。
2. **上游 GitHub `main` 与 npm 2.1.0 是同一套 douyin 文件**（API 列目录），同样没有 IM 命令。
3. **社区有现成可读私信的实现**（Web 接口逆向 + WebSocket 实时接收）；**群消息没有独立项目**，但群会话与私信同一通道（会话列表 + 按会话拉消息），douim 明确支持 groups。
4. 抖音开放平台「IM 消息能力」本轮未取到文档正文 → **未验证**，不作结论依据。

## 一、2.0.3 vs 2.1.0（本机实测）

`npm pack @jackwener/opencli@2.1.0` → 解包到 `tmp/douyin-im/pack/`，与全局 2.0.3 的 `clis/` 全树按 md5 对比（1321 vs 1323 文件）。

**全仓新增仅 2 个，均非抖音：** `clis/instagram/_shared/search-web-client.js`、`clis/weixin/create-sticker.js`。
**内容改动 32 个：** twitter 13、xiaohongshu 9、rednote 5、band 1、jd 2、chatgpt 1、claude 1、instagram 1、reddit 1。**`clis/douyin/**` 改动 0。**

`opencli douyin` 命令（两版完全一致，17 条；私信/群 = 0 条）：

| 命令 | 读/写 | 命令 | 读/写 |
|---|---|---|---|
| activities | read | profile | read |
| collections | read | publish | write |
| delete | write | search | read |
| detail | read | stats | read |
| draft | write | update | write |
| drafts | read | user-videos | read |
| hashtag | read | videos | read |
| location | read | whoami | read |
| login | write | | |

- 全部 cookie 策略、无一条碰 IM。读=活动/合集/视频详情/草稿/话题热点/POI/账号/搜视频/作品指标/用户视频+评论/作品列表/登录账号；写=删作品/存草稿/登录/定时发布/改视频。
- 2.1.0 无 CHANGELOG；README 中英全文「私信」只出现 1 次，指 `opencli-plugin-goofish`（闲鱼私信），与抖音无关。

## 二、上游态度

- issue 搜 `douyin`：**29 条**，全是数据面/风控（#2888 风控数据错、#2197 stats 接口下线、#2890 `--timeout` 被拒），**无一条问私信**。
- 搜「私信」：issue 3 条无关；PR 6 条，唯一相关是 **#2536 `feat(xiaohongshu): add dm-list, dm-read, dm-send for web IM (私信)`**，2026-09-21 开、10-12 更新，**仍未合并**。
- 判断：不是「明确不做」，而是**没做过、也没人提**；连已提交的小红书 `dm-*` 私信 PR 都还挂着。

## 三、社区方案

| 项目 | 读什么 | 实现方式 | 最近更新 | 门槛 | 可信度 |
|---|---|---|---|---|---|
| [cv-cat/DouYin_Spider](https://github.com/cv-cat/DouYin_Spider) ★3834 | 私信收发 + WebSocket 实时接收（文本/表情/语音/图片/分享视频）、会话列表；群聊未单列，走同一 IM 协议 | Web 接口逆向（`imapi.douyin.com` protobuf）+ dtrait 签名（纯 Python） | pushed 2026-10-23 | 抖音 web cookie（须含 `UIFID`）；无需企业号 | 高（README 实证、活跃） |
| [Rockedw/douyin-web-api-sdk](https://github.com/Rockedw/douyin-web-api-sdk) ★63 | 私信发送（文本/图片/动态表情/视频卡片）、WebSocket 接收、陌生人会话；有 `isGroup` 但未写群读 | Java SDK 封装 Web IM protobuf + WS 长连接 | pushed 2026-04-27 | Java 17 + 手工抓包参数（sessionId/userId/accessKey/deviceId） | 中（文档细，停更半年） |
| [xqe-bkflda/douim](https://github.com/xqe-bkflda/douim) ★2 | 私信 **和群聊**（groups 过滤、群成员 cmd 605、群创建时间） | Android 逆向抖音 IM（protobuf over HTTP，cmd 100/200/301/605/901/2006/12048），本地 HTTP API `127.0.0.1:8791` | pushed 2026-12-09（最新） | Android 装 APK + 抖音登录态；无需企业号 | 中高（协议表具体，star 极少） |
| [mf-yang/douyin-creator](https://github.com/mf-yang/douyin-creator) ★19 | 规划 朋友/陌生人/**群**消息（`interaction message list --type friends\|strangers\|groups`） | Playwright 浏览器自动化 | pushed 2026-04-02 | 全功能标 🚧 待实现；npm `@openclaw-cn/douyin-creator` **404 未发布** | 低（只有设计） |
| 抖音开放平台 IM 能力（企业号/小程序） | 官方私信收发 | 官方 API | — | 企业号资质 + 应用审核 | **未验证**（仅搜索结果） |

## 四、可执行建议

1. **别指望升级。** 2.1.0 = latest，升完 douyin 命令表一字不变；要私信只能自己加或接第三方。
2. **走插件路线、不改上游**：opencli 支持 `opencli plugin install github:user/opencli-plugin-x`，已有 `opencli-plugin-goofish` / `-taobao` 两个聊天/私信插件先例；新插件命令名照 PR #2536 的 `dm-list / dm-read / dm-send`。
3. **技术前提**：抖音 IM 是 **protobuf over HTTP（`imapi.douyin.com`）+ WebSocket 长连接**，不是现成 JSON 接口。opencli 现有 douyin 适配器（cookie + CDP 抓页面 JSON）**不能直接套**；要复用只能照抄 cmdid 表或直接调现成服务。
4. **最快拿到数据**：`douim`（APK + 本地 8791 HTTP API，唯一同时覆盖群聊且更新到今天）或 `DouYin_Spider`（Python，cookie 即可）。都不需要企业号，但都要真登录态，属账号级操作，注意风控与合规。
5. **群消息**：没有「只读群」独立工具；群会话与私信同通道（会话列表 → 按会话拉消息），`douim` 的 groups 过滤是当前最明确的群读入口。

### 核验命令（可复现）

- `npm pack @jackwener/opencli@2.1.0` → tgz 1595 files / 2.1 MB
- `npm view @jackwener/opencli dist-tags` → `{ latest: '2.1.0' }`
- md5 全树对比脚本 `tmp/douyin-im/pack/cmp.js` → 新增 2 / 删除 0 / 改动 32 / douyin 0
- GitHub API `contents/clis/douyin`（main）→ 与 npm 2.1.0 同套
