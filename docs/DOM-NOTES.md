# DOM 技术底稿（抖音 IM 只读命令）

最后更新：2026-12-11

原稿：`...\tmp\douyin-im\E-adapter-notes.md`（逐轮过程与自测数字在原稿）。**[实测]** = 本机真跑；**[未验证]** = 推断/样本不足。

## 1. 入口与会话域

- 入口 `https://www.douyin.com/chat`（www 域）；覆盖层统一 `siteSession:'persistent'`，暖标签 session 名 `site:douyin`，可跨命令复用。**[实测]**
- `--site-session ephemeral` 复用同 profile cookie（有登录态）但每次全新标签，`/chat` 冷导航 7~40s。**[实测]**
- `browser eval` 附不到 adapter 暖标签，只能为同名 session 新开 browser surface 标签。**[实测]**

## 2. 四个选择器

| 部件 | 选择器（`[class*=…]`，类名带 hash，别写死全名） |
|---|---|
| 会话项 | `div[class*="conversationConversationItemwrapper"]`；标题 `[class*="conversationConversationItemtitle"]` |
| 消息行 | `div[class*="messageMessageBoxselectableRow"]`；发送者 `[class*="MessageBoxMessageTitletitleWrapper"]` |
| 公告卡 | `[class*="RightPanelAnnouncementannouncementTabPage"]` / `…list` / `…card` |
| 成员行 | `[class*="GroupParticipantsdetailparticipantsArea"]` 内 `[class*="detailitemitem"]`；名字 `…detailitemname`；身份 `…detailitemtagstags` |

- 群/单聊：挂 `commonConversationIcon*` = `group`，挂 `commonIMAvatar*` = `direct`，都无 = `unknown`。**[实测]** 别靠预览文字，`[群聊邀请]` 会误标。
- tab 条 `div[class*="componentsRightPanelgroupTabs"]` + `div[class*="semi-tabs-tab"]`；**1:1 没有这条** → 「不是群」最可靠判据。**[实测]** 但可能「在 DOM 里、rect 0×0」→ 要分开 `barInDom` 与 `barNow()`。

## 3. 会话列表

- **虚拟滚动，只挂约 11 行**：容器 `div[class*="conversationConversationListwrapper"]`，实测 `scrollHeight 1004 / clientHeight 689 / 最大 scrollTop 315`，滚到底只再换出 3 条。**[实测]**
- 滚动容器别硬编码单层 class：从任一行向上找第一个 `overflow-y: auto|scroll` 且 `scrollHeight > clientHeight + 20` 的祖先。
- 标题 innerText = `名字\n[杂行]\n时间`（实测 `某人\n25\n44分钟前`）：取**第一个像时间的行**，正则带可选 `\s+\d{1,2}:\d{2}`，否则 `昨天 16:01` 会并进 `last_message`。**[实测]**
- 昵称**后到**（先数字 uid 再换名），轮询要含「还有纯数字标题」；复用暖标签可能停底部，采集前先 `scrollTop = 0`。**[实测]**

## 4. 消息区

- **`column-reverse` 虚拟列表**：`scrollTop = 0` 是最新，更早历史在**负** scrollTop（实测可写 `[-6716, 1]`）；写正值被夹到 1px。翻页 `scrollTop = before - clientHeight`。**[实测]**
- 窗口约 15 行，`--limit` 超出最多滚 5 轮、每轮 0.6~0.65s、「没变多就 break」，最终 `slice(-limit)`。**[实测]**
- 合并旧页取「新快照尾 == 旧快照头」的**最长重叠**再 prepend；只按文本去重会把连发两条 `OK` 误合。**[实测]**
- 切会话必须**五连事件**：`pointerdown` / `mousedown` / `pointerup` / `mouseup` / `click`（`MouseEvent`，坐标 = rect 中心）；只调 `.click()` 不生效。**[实测]**
- **按名字点，不按 index 点**：列表会因新消息重排；在同一趟 `evaluate` 内匹配实时列表（精确→子串），index 只兜底。**[实测]**
- 点开后会**残留上一个会话的行**：点前记签名（行数 + 首末行文本），点后轮询到**签名变化**再采集。**[实测]**
- 发送者只在**块首行**：后续行隐藏名字，标志是子元素 `messageMessageBoxhideAvatar`（不在行 className）；无名字 + 有该子元素 → 继承上一条 sender，否则留空（1:1 常整段无名字，不编）。行内文会重复名字，剔除等于 sender/身份标签的行。**[实测]**

## 5. 群面板

| 部件 | 选择器 |
|---|---|
| 右侧会话标题 | `[class*="RightPanelHeadertitleContainer"]`（群标题形如 `名字(500)`） |
| 公告字段 | `…Announcementnickname`（发布者）/ `…roleTag`（群主·管理员）/ `…time` / `…content` |
| 成员概览入口 | `[class*="GroupParticipantsoverviewcontainer"]`；`…description`（`cursor:pointer`）点开完整成员列表 |
| 分组标题 | `[class*="detailitemtitle"]`：`群主/管理员(7人)`、`群成员(493人)` |

- 公告正文**只取 `content` 节点**（取 card 全文会让 `roleTag` 混进正文），换行折空格。**[实测]**
- 成员 role：行内 tag 给 `群主/管理员`；无 tag 且落在 `群成员(N人)` 分组下才记 `成员`（分组标题是 DOM 事实）。**[实测]**
- 只点：会话项、`公告`/`设置`/`聊天` tab、`群聊成员` 标题；`邀请`/`移除`/`退出群聊` 一律不碰。
- 三个必须的等待 **[实测]**：① 面板先挂载、数据后到（公告卡 ~200ms，成员更晚、spacer 后置）；② tab 常已停目标页，复用后点它不重挂载 → 先轮询 `curConversation`；③ 成员滚动位置跨命令残留 → 先 `scrollTop=0` 再用分组标题确认。
- 面板只渲前 3~4 行且无 spacer 时「聊天→设置→重开面板」重试一次（阈值：不足 10 行）。**[实测]**

## 6. 成员 fiber 取 uid

| 事实 | 状态 |
|---|---|
| fiber 挂在**行元素本身** `div.detailitemitem`（`via 0` 命中 100%：71/71、171/171、157/157 次） | [实测] |
| `participant` 在 **depth 2**：`row.__reactFiber$… → .return → .return.memoizedProps.participant`（G 报告的 `row[fk].return` 少一层） | [实测] |
| 虚拟滚动会重挂载，每趟重读节点即可；`dupUid` 就是重挂载重叠量（71→50 行 21 重复；171→109 行 62 重复） | [实测] |
| 空名行是否也带 participant | [未验证]（采样 `emptyName=0`） |

实现不写死：`readParticipant(node)` 试 `node` / `parentElement` / `parentElement.parentElement`（via 0~2），每个再沿 `fiber.return` 上溯 0~7 层找 `memoizedProps.participant`（访问包 try/catch）。**[实测]**

## 7. 去重键与 `total` / `truncated`

- 降级链 **[实测]**：`userId` → 取不到用 `secUid` → 都取不到才回退 `name+role`；前缀 `u:` / `s:` / `n:` 互不串。输出列**只放 `userId`**，取不到是空串，不拿 `secUid` 冒充。
- `total` = 成员面板标题 `群成员(500)` 里的数字，**限定当前面板**（复用暖标签时旧面板还在 DOM，实测抓到过别的群的 914）；解析不到 = `0`，不是「没人」。
- `truncated` = 「这份输出不是全量」：群成员 `collected < total`（total=0 时退化为「还能滚」`atBottom=false`）；inbox = 预算用完时列表仍能滚；公告 = `cardsInDom > items.length`。
- 自证：每趟 `domUids == outUids`（同趟内比），`--limit` 截断时才允许 `outUids < domUids`；跨链路不能证集合相等（虚拟列表起点不同）。

## 8. 时间预算与暖标签

- 每次调用上限 60s（超时 exit 75）；`/chat` 冷导航实测 7.2 / 10.1 / 14.7 / 22.2 / 36.5 / 40.1s，**大头是导航不是轮询**。**[实测]**
- 单趟 `page.evaluate` 即一趟扩展往返：健康 0.17s，遮挡/繁忙 5~26s → 「少趟数」更省时间，群命令把整条流程合成**一趟** evaluate。**[实测]**
- 全局 deadline 从 func 起算（约 25s 墙钟），逐段 `remainingMs(reserve)` 切分；预算为 0 时 hint 说明「预算在列表阶段用光」，不静默返回空。成员 flow 地板 `max(min(6000, hardLeft-800), min(14000, remainingMs(600)))`，硬上限 `60000-1500`。
- 取舍：宁可少拿几条 + `truncated=true`，也不撞 60s 强杀（会变 exit 75，信息全丢）。
- 耗时对**窗口可见性**敏感：前台 8.7~11.3s（抽取 7.2~8.0s），遮挡 15.5~20.4s（每趟 0.3s→1.1s）；报「9s」须注明是前台测的。**[实测]**
- 调试：`OPENCLI_DY_DEBUG=1` 打阶段耗时与 fiber 计数到 stderr。

## 9. 失败边界

- `panel-not-rendered` / `member-overview-missing` → exit **66**（是群，hint 带 stage / 重试次数 / 暖标签 URL / tab 条三态）；「不是群」→ exit **2**。重试上限 **1 次**，两次都撞上就诚实 66。**[实测]**
