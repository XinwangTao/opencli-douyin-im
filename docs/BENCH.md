# 性能基准（tools/bench.mjs）

最后更新：2026-12-12

量抖音只读命令的真实耗时，给"改之前 / 改之后"留下可复跑的对比数据。

- 工具：`tools/bench.mjs`（纯 Node ESM，无第三方依赖，`type: module`）
- 基线：`tools/bench-baseline.json`（含真实群名 / 作品 ID / 耗时，**已 gitignore，不入库**）

## 怎么跑

```bash
node tools/bench.mjs run                    # 9 条用例 × 2 轮，写 tools/bench-baseline.json（约 3~5 分钟）
node tools/bench.mjs run --runs 1            # 快速过一遍
node tools/bench.mjs run --runs 3 --skip-comments   # 只测不涉及 comments 的 6 条（别人在改 comments.js 时用）
node tools/bench.mjs run --out out/my.json   # 换个落盘位置
node tools/bench.mjs show                    # 读回上次基线，不跑命令
node tools/bench.mjs diff                    # 读基线 → 重跑 → 逐条 before → after
node tools/bench.mjs diff --runs 1           # 对比也只用 1 轮（更快、更糙）
```

| 参数 | 含义 | 默认 |
| --- | --- | --- |
| `--runs N` | 每条跑几轮（1~20），min/median/max 取自这些有效样本 | 2 |
| `--out <path>` | `run` 写 JSON 的位置 | `tools/bench-baseline.json` |
| `--baseline <path>` | `show` / `diff` 读的基线 | 同上 |
| `--group G` | 群名 / 关键词，填进 `messages`、`group-announcements`、`group-members`。**必须显式传**，占位默认值 `示例群` 不指向任何真实会话 | `示例群` |
| `--aweme A` | 评论用例的作品 ID。**必须显式传**，占位默认值不指向任何真实作品 | `7000000000000000001` |
| `--timeout S` | 单条超时秒数（5~300）；超时记 `timeout` 后跑下一条 | 40 |
| `--no-warm` | 跳过开跑前的暖标签 | 不跳过 |
| `--skip-comments` | 跳过 3 条 comments 用例（limit 10 / limit 50 / stop-at-cid），只测剩下 6 条 | 不跳过 |
| `--contended` | 手工把本次标成「有并发」环境（JSON `environment=contended`） | 按证据自动判定 |

退出码：0 完成 / 1 基线读不到或全失败 / 2 参数非法。

## 测什么

全部**只读**，严格串行（所有 douyin 命令共用一个暖标签，并发会互相打断）：

```
inbox                                   opencli douyin inbox -f json
inbox --unread                          opencli douyin inbox --unread -f json
messages (<group>)                      opencli douyin messages <group> --window background
group-announcements (<group>)           opencli douyin group-announcements <group> --window background
group-members (<group>, limit 5)        opencli douyin group-members <group> --limit 5 --window background
videos (limit 5)                        opencli douyin videos --limit 5
comments (limit 10)                     opencli douyin comments <aweme> --limit 10
comments (limit 50)                     opencli douyin comments <aweme> --limit 50   ← 全量读的上限
comments (limit 20, stop-at-cid)        opencli douyin comments <aweme> --limit 20 --stop-at-cid <known-cid>
                                        ← digest 的增量读法（早停），known-cid 取自 tools/.digest-state.json
```

群命令带 `--window background`：foreground 会抢焦点，且 `group-members` 在后台窗口更稳。
`comments (limit 50)` 是额外的一条，用来代表 `digest` 的全量用量；改 comments 翻页/早停时它最能说明问题。

`comments (limit 20, stop-at-cid)` 测的是 digest 每次跑的真实形态：`--stop-at-cid` 是上次读到的最新 cid
（`seen_comments[<aweme>].max_cid_by_time`，与 `tools/digest.mjs` 同源），翻到它就停。
`tools/.digest-state.json` 不存在、里面没有这个作品、或 cid 读不出来时，这条记 `skipped`（表格 `(S)`），
**不会**让整轮基准失败——所以刚清过状态或换 `--aweme` 时看到 `(S)` 是正常的。

**不测写命令**：`group-send` / `publish` / `delete` / `update` / `draft` / `login` 在
`WRITE_COMMANDS` 里硬编码拦截，出现在用例参数里会直接抛错。

## 干净基线（2026-12-12，`--runs 3`、已预热、`environment: clean`）

改完 `comments` 固定开销后重跑的基线，单位 ms（后面所有 before/after 都以它为准）：

| 命令 | min | median | max | 来源 |
|---|---|---|---|---|
| inbox | 2916 | 2989 | 3001 | bench-baseline.json |
| inbox --unread | 4989 | 4993 | 5017 | bench-baseline.json |
| messages (示例群) | 7712 | 8267 | 9045 | bench-baseline.json |
| group-announcements (示例群) | 995 | 1948 | 2035 | bench-baseline.json |
| group-members (示例群, limit 5) | 2008 | 3000 | 3001 | bench-baseline.json |
| videos (limit 5) | 5428 | 5706 | 6680 | bench-baseline.json |
| comments (limit 10) | 1102 | 1793 | — | 另一次带 comments 的跑 |

两点必须说清，否则会拿错数据比：

- 当前落盘的 `tools/bench-baseline.json` 是 **`skip_comments: true` 的 6 条**（跑的时候有人在改
  `comments.js`），`results` 里**没有** comments 用例——`comments (limit 10)` 的 1102 / 1793 来自
  另一次带 comments 的跑，**不在这个文件里**。要一份含 comments 的正式基线，就在没并发时另跑一次
  `run`（不带 `--skip-comments`），别用 `show` 读出来的是 6 条就以为少了。
- `comments (limit 50)` 与 `comments (limit 20, stop-at-cid)` 这一轮都没进基线（后者还依赖
  `tools/.digest-state.json`，缺 known-cid 时记 `(S)`）。

`comments (limit 10)` 的 min 1102ms 就是这轮性能改造的目标数字：早期同样一条要 8~19s，
其中 6.7~7.2s 花在「先打开视频页」这个固定开销上（见 CHANGELOG 0.7.0）。

## 怎么看输出

```
环境：干净（clean）  无瞬时失败，跑前跑后都没有别的 opencli 进程
预热：已预热（4448ms）
命令                                      min    median      max   行数   exit
inbox                                    2916     2989     3001     11      0
comments (limit 10)                      1102     1793        -     10      0
comments (limit 20, stop-at-cid)            -         -        -      -    -(S)
```

- `min / median / max`：有效样本的毫秒数；`median` 偶数样本取中间两个的平均。
- `行数`：`env.data` 的条数（`{"ok":true,"data":[...]}`）。`-` 表示没拿到成功信封。
- `exit`：最后一轮的退出码。后缀含义：`(T)` 超时、`(F)` 两次都没跑通、`(P)` 只拿到部分样本、
  `(S)` 跳过（依赖不可用，例如拿不到 `--stop-at-cid` 要的 known-cid）。
- 表头上方两行永远写明**环境（干净 / 有并发）**与**已预热 / 未预热**，以及预热本身耗时
  （冷启动不该混进第一条用例）。`environment` 也写在 JSON 里。
- 如果出现「瞬时失败 N 次已重试」，说明另一个任务在抢同一个暖标签（典型报错
  `detached_mid_command`）。这类失败**不进** `times_ms`，只在 JSON 里记 `transient_failures`。

`diff` 额外给 `before → after` 与百分比：`|Δ| < 3%` 记「持平」，超过才说「慢 x% / 快 x%」。
本次跳过的用例（例如 `--skip-comments`）用并集行显示，after 一列是 `-`、结论是「跳过（本次未测）」，
不会悄悄从表里消失。

## 基线可读性

同一条用例的三个数各有含义，别混着用：

- **`min` 是这台机器的能力下限**：暖标签热着、浏览器一口气跑通时最快能到多少。判断
  「这条命令到底要几个请求、CPU 够不够」就看它；代码改好了 min 一定会往下走。
- **`median` 是常态**：日常调用时的真实体感。对外报数、判断「用户等多久」用它。
  只有 2 轮样本时 median 等于两个数的平均，波动一大就没什么意义，这也是默认 `--runs 2` 要升到 3 的原因。
- **`max` 只说明最坏情况**：一次卡顿、一次重签名就能把它顶起来，单独看不代表性能。

**波动 >50% 就是不可信数据。** 同一条用例 `(max - min) / min > 50%`（JSON 里 `spread_pct > 50`）时：

- 该条**需重测**，不要拿它当 before/after 的基准。表尾会打一行「数据不稳：xxx 188%」指出来。
- 两个常见原因：① 并发争用——两个任务抢同一个暖标签，浏览器在排队而不是在干活；
  ② 长时间空闲后的冷启动漂移——首条最慢、后面趋稳（`[2981, 2001, 1034]` 这种单调下降就是）。
  两种都要重测，但只有 ① 是「环境脏」，② 是「这条命令本身有预热成本」。
- 别用「取平均」糊过去：污染方向不确定（实测能 −75%~+175%），平均出来的是个不存在的数。

**`environment` 与波动是两件事。** `environment` 只说环境干不干净，证据只有两条：跑的过程中有没有
瞬时失败（`detached_mid_command`）、跑前跑后能不能探测到别的 `opencli` 进程（`peer_probes`）。
两者都没有才记 `clean`。波动大但环境干净，说明是冷启动/机器抖动，重测那一条即可，不用整轮重跑。

**怎么判断环境干净**（跑之前/跑之后各看一眼）：

1. 跑之前：没有别的 `opencli` 进程在跑（`Get-CimInstance Win32_Process -Filter "Name='node.exe'"` 里
   不该有 `opencli ... main.js douyin ...`；`tasklist | findstr /i node` 只能看有没有，看不到命令行）。
   `bench.mjs` 自己在开跑前和跑完后各做一次同样的探测，结果写进 JSON 的 `peer_probes`。
2. 跑之后：`environment` 是 `clean`——没有瞬时失败、`peer_probes` 里也没有别人的 PID。
3. 有人正在改 `comments` 相关代码时，用 `--skip-comments` 只测其余 6 条；等那边收工再补 comments，
   两次结果别混成同一条基线。
4. 知道有人在跑但恰好没踩出失败时，用 `--contended` 手工标注，别让脏数据伪装成 clean。

## 数据怎么用

1. 动性能相关代码**之前**先 `run`，把 `tools/bench-baseline.json` 留下来（这就是 before）。
2. 改完再 `diff`：逐条的 before → after + 涨跌百分比，直接当结论贴。
3. `diff` 不覆盖基线，只有 `run` 写盘。噪音大时看「基线可读性」那节：**min** 最接近真实下限、
   **median** 是常态；两者背离或波动 >50% 就是不可信数据（抢标签或冷启动），要重测。
   要可信结论用 `--runs 3`，并在没人抢标签时跑。

## 已知限制

- 所有 douyin 命令共用一个浏览器暖标签：**同一时刻只能一个任务在跑**，否则会
  `detached_mid_command`。工具内置瞬时重试（每条最多多试 3 次），但两个任务同时跑仍会互相污染。
- 预热失败不中断基准，只在表头标出来。
- `--skip-comments` 跑出来的基线**只有 6 条**（JSON 里 `skip_comments: true`），comments 的 before/after
  不能拿它比：`diff` 会把 comments 行显示成「跳过（本次未测）」。补齐要另跑一次带 comments 的 `run`。
- `environment` 是证据推断，不是物理隔离的证明：没有瞬时失败、探测也没有别人的 `opencli` 进程，
  就只能记 `clean`；确实知道有旁路并发时记得加 `--contended`。探测是「点采样」（跑前/跑后各一次），
  中间撞上的并发只能靠瞬时失败发现。
- `rows` 随实际返回条数变化（`inbox` 会因新消息增减），只用来确认命令真取到东西，不是稳定指标。
- 基线 JSON 含真实群名与作品 ID，耗时又和机器状态强相关，只作本机 before/after 参照，不入库。
