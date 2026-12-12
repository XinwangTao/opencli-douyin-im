# G — 抖音群公告 / 群成员 DOM（真机实测）

> 登录 `douyin.com/chat`，session `dyprobe`。样本：2 群（`示例群A`=500 人、`示例群B`=34 人）+ 1 个 1:1。类名取自实测 `className`。
> 缩写：`P`=`RightPanelAnnouncement`、`GP`=`GroupParticipants`、`CI`=`ConversationInfo`。

## 摘要
- 群 4 tab 在 `.componentsRightPanelgroupTabs` 下（`div.semi-tabs-tab`，`role=tab`）；**tab 用 `.click()` 可切**，仅会话列表行须五连事件。
- 公告 `.Pcard`：昵称/身份/时间/正文，**无标题**。
- 成员：设置页只渲 8 头像；`.GPoverviewheaderArea` → `.GPdetailparticipantsArea` 为**虚拟滚动**，DOM 恒 ~11 行。
- uid/role 数值不在 DOM，只在 React fiber `props.participant`（role 1=群主 2=管理员 0=成员）。

## A. 群公告
**切换**（实测生效）
```js
[...document.querySelectorAll('.componentsRightPanelgroupTabs .semi-tabs-tab')]
  .find(e=>e.innerText.trim()==='公告').click()
```
`aria-controls=semiTabPanelannouncement`；激活态 `semi-tabs-tab-active`；未读红点 `.componentsRightPaneltabRedDot`。
**结构**：`#semiTabPanelannouncement`（失活后 pane 仍留 DOM）› `.Plist`（overflow-y:scroll）› `.Pcard`×N：
- `.Pheader` = `.commonIMAvataravatarContainer>span.semi-avatar>img` + `.PmiddleHeader`
- `.PmiddleHeader` = `.Pname{ .Pnickname / .commonBaseTagbaseTag.ProleTag 群主|管理员 }` + `.Ptime`
- `.Pcontent` 正文，内含 `a.commonLinkableTextlink.PlinkText`×k

innerText 行序：`0 昵称 / 1 身份tag(普通成员无此行) / 2 时间 / 3.. 正文(多行，URL 独占行)`。样本：
```
用户A / 群主 / 2026年10月15日 17:30 / 主页大群人数扩充了，嘉立创pcb的讨论…
用户A / 群主 / 2026年9月27日 13:02 / 欢迎大家互相分享打的PCB挂件… / 链接:https://pan.baidu.com/s/***
```
`card.querySelector('[class*=title]')`=null → 无标题；URL 取 `a.PlinkText.href`。
**加载**：1~2 条时 `scrollHeight===clientHeight===646` → 追加不可观察，无「加载更多」。切「聊天」后 pane 残留（可复用），**切会话即卸载**。无 announcement 请求 → 走 WS。
**空公告群：未验证**（本机 2 群都有公告）。

## B. 群成员
**入口**：设置 tab → `div.RightPanelSettingssettingsTabPage` 第 1 个 `.CIgroupContainer`：
- `.GPoverviewheaderArea`（**入口**）= `.GPoverviewdescription`"群聊成员" + `.GPoverviewcount`"500/1000"（成员数/上限）+ svg
- `.GPoverviewcontentArea` = `div.overviewitemcontainer`×8（avatar + `.overviewitemname`）+ `div.GPoverviewactionItem`×2（邀请/移除，勿点）

**完整成员页**：`div.GPdetailtransitionWrapper` › `.GPdetailheaderArea›.GPdetailtitle`"群成员(500)"（权威总数）、`.GPdetailsearchArea›input`、`.GPdetailparticipantsArea`。其首子 div 的 children = `[顶部spacer 高60648] + [div.detailitemcontainer×~11] + [空div] + [底部spacer]`。
单行（高 67）：`div.detailitemcontainer` › `div.detailitemitem` = avatar / `div.detailitemname` 昵称 / `div.detailtagstags`（每行都在，普通成员空串）。
**踩坑**：分段头容器首子是 `.detailitemtitle`（如 "群主/管理员(7人)"）**且同时含该段第一条成员** → 不能按「每容器=1 人」数。
**身份/uid**：身份只有文本 `群主`/`管理员`/空，看 `.detailtagstags` innerText（别按元素存在判）；uid 无 `data-*`、`img.alt` 空、`img.src` 为 opaque token。实测取法：
```js
const fk=Object.keys(row).find(k=>k.startsWith('__reactFiber'));
const p=row[fk].return.memoizedProps; // {conversationId,participant,isSocialGroup,title}
p.participant // {userId:"7000000000000000000",secUid:"示例secUid…",alias:"",role:"2",sortOrder:{…}}
```
role 与 DOM tag 逐条吻合，无在线状态。
**规模**：500 群 `7+493`、`61320/557`；34 群 `1+33`、`2360/557`；两者挂载行均 11（sh/ch）。行高 67、段头 107（`61320≈500×67`）→ **全量在内存的纯虚拟滚动，非分页**，无「查看更多」，滚到底即真实末位。DOM 恒 ~11 行 → 全量须滚动累积 + userId 去重。改 `scrollTop` 会让虚拟器错位（下滚有效上滚不回），重挂载靠切走再切回。
**总数**：会话头 `示例群A(500)` = title`群成员(500)` = `7+493` = 设置卡 `500/1000`（分母为上限）；34 群 `(34)`=`1+33`。DOM 行数只 11 → **总数只取 title 括号**。

## C. 反例：1:1 私信
```js
document.querySelectorAll('div.semi-tabs-tab').length   // 群 4，单聊 0
document.querySelector('.componentsRightPanelgroupTabs') // 群 元素，单聊 null
```
单聊仍有 `.componentsRightPanelwrapper`，仅 2 子：`RightPanelHeaderconvHeader.RightPanelHeadernoHeaderTabs` + `componentsRightPanelnotHeaderArea`；`conversationConversationInfo` 亦无。
**最稳判别**：`!!document.querySelector('.componentsRightPanelgroupTabs')`；括号标题仅次要。

## 照抄建议
**公告**：五连事件点会话 → 等 ~1.5s → `.click()` 公告 tab → 轮询 2s 等 `.Plist` → 每卡取 `nickname/roleTag/time/content.innerText` + `links[].href`；切会话必须重读。
**成员**：点会话 → 设置 tab → 点 `.GPoverviewheaderArea` → 轮询 `.GPdetailtitle` 取括号数为 `total` → 循环取 `title=.detailitemtitle?.innerText||null`、`row=.detailitemitem`（null 跳过）、name/roleText 走 DOM、userId 走 fiber，**按 userId 去重**（重名实测存在）；到底判据 `scrollTop+clientHeight>=scrollHeight-4`，`collected>=total` 或连续两次不增长即停；不点 邀请/移除/退出群聊。

## 未验证
1. 空公告群空态（无样本）。2. 公告分页/虚拟滚动（最多 2 条，不溢出）。3. 红点类名仅样式表确认。4. 未跑满 500 条滚动累积。5. 能否一次取全部成员（fiber 上溯）未尝试。6. 资料卡是否含 uid/在线状态（未点）。7. 正文含 @/图片/卡片时的 content 结构。
8. 旁证：`clis/douyin/messages.js` 报 `buildChatUrl is not defined`、`group-members.js` 报缺包 `@juckwener/opencli`（他人模块 bug，未改）。
