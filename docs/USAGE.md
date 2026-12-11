# 抖音 IM 只读命令 · 用户手册

最后更新：2026-12-11

4 条命令，全部 `access:read`，只点开/滚动，不发消息。实现在 `~/.opencli/clis/douyin/`（覆盖层）。

## 1. 一页速查

| 命令 | 语法 | 参数 / 默认 | 输出列 |
|---|---|---|---|
| 会话列表 | `opencli douyin inbox [--limit N] [--unread]` | `--limit` 默认 **20**，1~100；`--unread` 默认 false | `index,name,last_message,time,unread,type,truncated` |
| 读消息 | `opencli douyin messages <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 | `index,sender,text,kind` |
| 群公告 | `opencli douyin group-announcements <关键词\|index> [--limit N]` | `--limit` 默认 **20**，1~200 | `index,publisher,time,text,truncated` |
| 群成员 | `opencli douyin group-members <关键词\|index> [--limit N]` | `--limit` 默认 **50**，1~500 | `index,name,role,user_id,total,truncated` |

公共开关：
- `-f table|json`：输出格式，脚本用 json。
- `--site-session ephemeral`：这次不用暖标签（退回一次性标签，冷导航更慢）。
- `--window foreground|background`：自动化窗口位置，默认 background。
- `<target>` 解析（后 3 条共用）：先会话名**精确**再**子串**（忽略大小写、剥掉 `（2）` 角标）；都没命中且是纯数字才当 inbox 的 `index`（1 起）。

## 2. 典型用法

```bash
opencli douyin inbox                          # 看全部会话
opencli douyin inbox --unread                 # 只看有未读的（一个都没有 → exit 66）
opencli douyin inbox --limit 100 -f json      # 尽量翻到底，脚本消费
opencli douyin messages "Pcb挂件" --limit 30   # 读某个群最近 30 条
opencli douyin messages "Pcb" -f json         # 子串匹配 + json
opencli douyin messages 2 --limit 10          # 用 inbox 里的 index 定位（纯数字才当 index）
opencli douyin group-announcements "Pcb挂件"   # 群公告
opencli douyin group-members "Pcb挂件" --limit 20   # 群里前 20 个成员
```

## 3. 列语义（看到这个值代表什么）

| 列 | 含义 |
|---|---|
| `unread` | 会话名角标里的数字（`Pcb挂件（2）` → 2）；`0` = 没有角标，不是「读过了」的官方证明。 |
| `type` | DOM 判定：挂 `commonConversationIcon*` = `group`，挂 `commonIMAvatar*` = `direct`，两者都无 = `unknown`（不靠预览文字猜）。 |
| `kind` | `text` = 有文字；`non-text` = 图片/表情/卡片，此时 `text` 为空（不伪造内容）。 |
| `role` | 群内身份，取自页面真实标签：`群主` / `管理员` / `成员`；取不到留空（不猜）。 |
| `user_id` | 成员的抖音 uid，从 React fiber 的 `participant.userId` 读；**成员去重就是靠它精确判重**，空串 = 该行 fiber 里没 uid（此时退回「名字+role」判重）。 |
| `total` | 群成员总数，来自面板标题 `群成员(500)` 的括号；`0` = 没解析到，不是「没人」。 |
| `truncated` | `false` 才代表这个命令的「全量」。inbox：列表预算内翻到底；群成员：`collected < total`；群公告：DOM 卡片多于返回条数。`true` = 只拿到可见部分。 |

## 4. 退出码

| 码 | 含义 | 遇到怎么办 |
|---|---|---|
| 0 | 成功 | — |
| 2 | 参数错：`--limit` 非法/越界（不 clamp）、缺 target、index 越界、目标不是群聊 | 看 stderr 的 hint（会列可用会话名/群名），改参数重跑 |
| 66 | 空结果：没匹配到会话/群里没公告/面板没渲染/`--unread` 过滤后为空 | 先跑 `inbox` 确认名字；`--unread` 为空时看 hint 里的 `truncated` |
| 75 | 超时（opencli 60s 强杀） | 见 §6 第 1 条，先 `--window foreground` 跑一次 |
| 77 | 未登录（`www.douyin.com` 会话失效） | 在 Chrome 里打开 `https://www.douyin.com/chat` 登录后重跑 |

## 5. 三个必须知道的运行代价

1. **不能并发**：四条命令共用同一个暖标签（`siteSession:'persistent'`，`site:douyin`）。两条同时跑会互相抢标签、互相打断。串行跑没问题。
2. **冷启动慢是正常的**：没有暖标签时（第一次 / 标签被关 / 重启后）要付一次 `/chat` 冷导航，实测 **7~40s**，那一次必然超过 20s 目标。跑第二条起才是 3~8s。
3. **后台标签被 Chrome 节流**：被遮挡时单趟 `evaluate` 能到 26~70s，四条命令会全部 exit 75。处置：先 `opencli douyin inbox --window foreground` 跑一次，把自动化窗口拉到前台。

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
| 群成员命令偶发慢到 40s+ | 冷标签首次导航 + 面板重挂载 | 先随便跑一次 `inbox` 暖标签；别在 `--site-session ephemeral` 下抠速度 |

排查耗时：`OPENCLI_DY_DEBUG=1` 会把每阶段耗时打到 stderr（如 `ensureChatPage 0.17s / flow 7.6s`）。
改完/装完自检：`opencli adapter check douyin/{inbox,messages,group-announcements,group-members}` 应 `errors:0`。

## 7. 已知局限

1. **冷启动**：无暖标签时仍付 7~40s 冷导航，那一次必然超 20s。
2. **`--limit` 可能拿不满**：消息窗口约 15 行、最多滚 5 轮；`--limit 200` 常只回 11~40 条，返回实际条数（`slice(-limit)`），不报错也不伪造。
3. **群成员只拿预算内滚到的**：`--limit 50` 能满；500 人群 `--limit 500` 拿不全，带 `truncated=true` 返回已拿到的行（设计内降级）。
4. **成员去重是 `名字+role`**：同群两个同名同身份的人会合并成一条（fiber 里的 userId 没接）。
5. **同一角色内顺序偶尔与面板不一致**（陈旧窗口先被采到），角色分组始终正确。
6. **群公告滚动合并未在真群验证**：现有群公告各 1~2 条，列表没溢出；溢出时靠 `truncated` 报。
7. `total=0`（标题解析不到）的路径未实测。
8. 附件正文只取文本：公告里的 URL 不单独输出，换行折成空格。
9. 只读，唯一副作用是**点开会话会把该会话标为已读**。
10. 四条命令共用一个暖标签：并发会互相打断；标签被遮挡会被节流（见 §5）。

## 8. 回滚 / 卸载

改动全在覆盖层 `~/.opencli/clis/douyin/`，npm 包 `@jackwener/opencli` 一个字节没动：
- 新增 5 个文件：`im.js`（共享 helper，本身不是命令）+ `inbox.js` + `messages.js` + `group-announcements.js` + `group-members.js`。
- 因为用户层与包内同名会覆盖，才多出这 4 条命令；删掉文件即恢复原状。

**推荐：只删这 5 个文件**（保留同目录其它本地覆盖，如 `hotlist.js`）：

```powershell
Remove-Item "$env:USERPROFILE\.opencli\clis\douyin\im.js","$env:USERPROFILE\.opencli\clis\douyin\inbox.js","$env:USERPROFILE\.opencli\clis\douyin\messages.js","$env:USERPROFILE\.opencli\clis\douyin\group-announcements.js","$env:USERPROFILE\.opencli\clis\douyin\group-members.js"
```

**`opencli adapter reset douyin`** 也能「恢复官方版本」，但它删的是**整个** `~/.opencli/clis/douyin/` 目录（连 `hotlist.js` 等既有本地覆盖一起删），别随手用。`adapter reset --all` 删所有站点覆盖，更危险。

删除后验证：`opencli douyin --help` 不再列出这 4 条；`opencli list --site douyin` 回到包内 18 条。
注：`convention-audit` 只读包内 `cli-manifest.json`，**不会**因为这些命令变多/变少，这是设计如此。
