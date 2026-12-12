# 性能基准（tools/bench.mjs）

量抖音只读命令的真实耗时，给"改之前 / 改之后"留下可复跑的对比数据。

- 工具：`tools/bench.mjs`（纯 Node ESM，无第三方依赖，`type: module`）
- 基线：`tools/bench-baseline.json`（含真实群名 / 作品 ID / 耗时，**已 gitignore，不入库**）

## 怎么跑

```bash
node tools/bench.mjs run                    # 8 条用例 × 2 轮，写 tools/bench-baseline.json（约 3~5 分钟）
node tools/bench.mjs run --runs 1            # 快速过一遍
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
| `--group G` | 群名 / 关键词，填进 `messages`、`group-announcements`、`group-members` | `Pcb` |
| `--aweme A` | 评论用例的作品 ID | `7717139893512926629`（评论最多的作品） |
| `--timeout S` | 单条超时秒数（5~300）；超时记 `timeout` 后跑下一条 | 40 |
| `--no-warm` | 跳过开跑前的暖标签 | 不跳过 |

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
comments (limit 50)                     opencli douyin comments <aweme> --limit 50   ← 接近 digest 的真实用法
```

群命令带 `--window background`：foreground 会抢焦点，且 `group-members` 在后台窗口更稳。
`comments (limit 50)` 是额外的一条，用来代表 `digest` 的用量；改 comments 早停时它最能说明问题。

**不测写命令**：`group-send` / `publish` / `delete` / `update` / `draft` / `login` 在
`WRITE_COMMANDS` 里硬编码拦截，出现在用例参数里会直接抛错。

## 怎么看输出

```
预热：已预热（4448ms）    总耗时 110.3s
命令                                      min    median      max   行数   exit
inbox                                   29095     29095    29095     11      0
comments (limit 50)                     15780     15780    15780     50      0
```

- `min / median / max`：有效样本的毫秒数；`median` 偶数样本取中间两个的平均。
- `行数`：`env.data` 的条数（`{"ok":true,"data":[...]}`）。`-` 表示没拿到成功信封。
- `exit`：最后一轮的退出码。后缀含义：`(T)` 超时、`(F)` 两次都没跑通、`(P)` 只拿到部分样本。
- 表头上方一行永远写明**已预热 / 未预热**，以及预热本身耗时（冷启动不该混进第一条用例）。
- 如果出现「瞬时失败 N 次已重试」，说明另一个任务在抢同一个暖标签（典型报错
  `detached_mid_command`）。这类失败**不进** `times_ms`，只在 JSON 里记 `transient_failures`。

`diff` 额外给 `before → after` 与百分比：`|Δ| < 3%` 记「持平」，超过才说「慢 x% / 快 x%」。

## 数据怎么用

1. 动性能相关代码**之前**先 `run`，把 `tools/bench-baseline.json` 留下来（这就是 before）。
2. 改完再 `diff`：逐条的 before → after + 涨跌百分比，直接当结论贴。
3. `diff` 不覆盖基线，只有 `run` 写盘。噪音大时 **min** 最接近真实下限、**median** 是常态；
   两者背离就是标签被抢了。要可信结论用 `--runs 3`，并在没人抢标签时跑。

## 已知限制

- 所有 douyin 命令共用一个浏览器暖标签：**同一时刻只能一个任务在跑**，否则会
  `detached_mid_command`。工具内置瞬时重试（每条最多多试 3 次），但两个任务同时跑仍会互相污染。
- 预热失败不中断基准，只在表头标出来。
- `rows` 随实际返回条数变化（`inbox` 会因新消息增减），只用来确认命令真取到东西，不是稳定指标。
- 基线 JSON 含真实群名与作品 ID，耗时又和机器状态强相关，只作本机 before/after 参照，不入库。
