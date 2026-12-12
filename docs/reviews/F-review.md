# F-review：抖音 IM 只读适配器（inbox / messages）独立审查

**结论：需修（3 major + 6 minor）。** 只读/安全/错误契约全通过；阻断项是「只采已挂载虚拟列表 → 静默截断」和 `messages` 滚动方向反了 + 5 轮轮询把 `--limit 200` 顶到 60s 全局超时。

## 问题清单

| 严重度 | 文件:行 | 现象 | 证据 | 建议 |
|---|---|---|---|---|
| major | im.js:82-103 / inbox.js:59 | 只读当前挂载的会话行，从不滚动会话列表 → 静默截断（`--limit 100` 也只回 12 条） | 容器 `conversationConversationListwrapper` scrollHeight=938 > clientHeight=689, overflowY=scroll；两次 inbox 行数 11/12 | 滚动会话列表再采，或返回 `truncated:true` 写进 hint |
| major | im.js:180-199 / messages.js:111-122 | 滚动只往**下**（`scrollTop=scrollHeight`），页面本就停在底部 → 拿不到更早历史；5 轮 ×（evaluate+wait 1s）常撞 60s | `messages 示例群 --limit 200` → **exit 75 / 75.0s**；重试 exit 0 / 49.9s 仅 rows=18 | 改向上滚，scrollTop 不变即 break，按剩余时间截断轮次 |
| major | im.js:18-19 | 固定 20s/15s 轮询 + 固定 wait，冷启动 20~56s，超「table ≤20s」标尺 | `inbox -f table` **39.9s**；`-f json` 30.2s；`messages` 19.9~56.1s；基线 `whoami` 66.2s 超时 | 降到 8s/6s 或改 `wait({selector,timeout})` |
| minor | im.js:163-165 | 「已读」回执行可能混入 `text`（原始 DOM 行 = `OK\|已读`；命令输出未复现，时序相关） | probe `innerText`：`OK\|已读` | 过滤 `/^已读$/` |
| minor | im.js:80,149 | 登录态用整页 body 正则：消息正文含「立即登录/请先登录」会误抛 77 | `bodyText.test(/扫码登录\|请先登录\|…/)` | 改检测登录弹窗选择器 |
| minor | messages.js:72 | 纯数字昵称被当 index（inbox 实测出现 name=`1234567890123456` 这种纯数字昵称，该 target 走越界分支） | 见实测段 | 先名字匹配再退回 index，或加 `--index` |
| minor | messages.js:77-80 | index 越界抛 EmptyResultError(66) 而非 ArgumentError(2) | 走 :77 分支 | 改掷 ArgumentError |
| minor | im.js:105,171 | `empty` 字段算了从不消费（死字段） | 两处 return | 删除或真正使用 |
| minor | 1:1 会话 | 私信 DOM 无 titleWrapper，`sender` 恒 `""` | probe 9 行 title 全 null；`messages 示例用户` 9 条 sender 全空 | 文档声明，或按气泡左右侧推断 |

## 已验证没问题的点
- **注册**：`opencli list --site douyin` 两条均 `access:"read"`；`adapter check douyin/inbox|messages` → `commands:1, errors:0`。
- **导航组合**：COOKIE + browser:true + navigateBefore:false + domain=`www.douyin.com`，`/chat\b` 命中不重复 goto，符合 D §11-3。
- **columns 对齐**：inbox `index,name,last_message,time,unread,type` / messages `index,sender,text,kind` 全 snake_case，json 键逐字段一致、无缺键。
- **参数校验**：`--limit 0/-1/abc/200(inbox)/201(messages)` 全 **exit 2 ARGUMENT**，无 Math.min 截断；`messages` 缺 target → exit 2。
- **错误契约**：未匹配 → `exit 66 EMPTY_RESULT` 且 hint 列出可用会话名；DOM 空 → EmptyResultError 带 url/bodyHead。
- **未读角标**：`示例群（2）` → name=`示例群`、unread=2。
- **安全（重点）**：三文件对 `fetch/XMLHttpRequest/keydown/Enter/send/delete/recall/login` **零命中**；点击只发生在会话 wrapper 的 5 连事件，滚动只 dispatch scroll；未硬编码昵称/群名/账号 id。
- **死循环**：轮询以 `Date.now()<deadline` 有界，滚动以 `MAX_SCROLL_PASSES=5` 有界。
- **「自身纯文本被标 non-text」未复现**：示例用户 纯文本行正确 `kind:text`；空 text 行对应 DOM `innerText=""`（图片/表情）。

## 实测命令与退出码
```
opencli list --site douyin                   exit 0  inbox/messages 均 access=read
opencli adapter check douyin/inbox|messages  exit 0  commands:1 errors:0
opencli douyin inbox -f table                exit 0  39.9s 11 items
opencli douyin inbox -f json                 exit 0  30.2s 12 rows
opencli douyin inbox --limit 3 -f json       exit 0  55.8s（首跑 75）
opencli douyin inbox --limit 0|-1|abc|200    exit 2  ARGUMENT
opencli douyin messages "示例群" -f json        exit 0  19.9s 18 rows
opencli douyin messages "示例群" --limit 3      exit 0  56.1s 3 行 text 全空 non-text
opencli douyin messages "示例群" --limit 200    exit 75 / 75.0s；重试 exit 0 49.9s rows=18
opencli douyin messages "示例群" --limit 0|201  exit 2  ARGUMENT
opencli douyin messages                      exit 2  ARGUMENT（缺 target）
opencli douyin messages 2 -f json            exit 0  30.2s（首跑 75）
opencli douyin messages "zzz-no-such"        exit 66（首跑 75）
opencli douyin messages "示例用户" -f json       exit 0  37.9s / 23.1s 9 rows
```
注：首跑超时关闭 probe 后重试均恢复（exit 0/66），60s 超时对冷启动余量过小。

STATUS={"status":"ok","changed":["tmp/douyin-im/F-review.md"],"verify":{"cmd":"opencli adapter check douyin/inbox","exit":0},"reason":""}
