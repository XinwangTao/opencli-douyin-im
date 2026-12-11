# opencli 适配器契约（验目标尺）

包 2.0.3，根 `$P=E:\APP\nodejs24\node_modules\@jackwener\opencli`，行号指该副本；未验证处标「未确认」。

## 1. 字段表（`cli({...})`，registry.d.ts:31-72）

| 字段 | 类型 | 默认 | 语义 |
|---|---|---|---|
| site/name | string | 必填 | 键=`site/name`（registry.js:42） |
| access | read\|write | 必填 | 缺失注册即抛错（registry.js:82-87） |
| description | string | '' | 空告警（validate.js:67） |
| aliases | string[] | — | 去重（registry.js:112） |
| domain | string | — | 决定默认 pre-nav 与会话域匹配（registry.js:68） |
| strategy | 5 枚举 | 见 §2 | 仅元数据，注册时展开（registry.js:61-81） |
| browser | boolean | 由 strategy 推 | 显式值优先（registry.js:64） |
| navigateBefore | true\|false\|string | 由 strategy 推 | 见 §3 |
| siteSession | ephemeral\|persistent | ephemeral | 见 §4 |
| defaultWindowMode | foreground\|background | background | 优先级 `--window`>env>本字段>background（execution.js:227,634） |
| defaultFormat | table…json | — | **渲染不读**：默认恒为 json（commanderAdapter.js:48），全 dist 无消费点 |
| args | Arg[] | [] | 见 §5 |
| columns | string[] | — | 见 §6 |
| pipeline / func | — | — | 二选一（validate.js:88）；browser 时 `func(page,kwargs)`（execution.js:129-136） |
| example/footerExtra/validateArgs/authStatus | — | — | 帮助/页脚/参数校验（:37-47,71） |

`Arg={name,type?,default?,required?,valueRequired?,positional?,help?,choices?}`（registry.d.ts:12-21）。

## 2. strategy

`public/local/cookie/intercept/ui`（registry.d.ts:5-11）。推导：`strategy ?? (browser===false?PUBLIC:COOKIE)`；`browser ?? (strategy∉{PUBLIC,LOCAL})`（registry.js:64-65）。仅 PUBLIC/LOCAL 走 `func(kwargs)` 无 page；COOKIE 有 domain 时自动 pre-nav 到 `https://domain`（registry.js:68-70），无 domain 时为 `true`（要认证上下文、不导航）。

## 3. navigateBefore 三态

`false` 不做 pre-nav，适配器自负导航；`true` 要认证上下文但不导航；`string` 运行前先 goto（execution.js:137-146）。例外：persistent 会话且当前页已在该 domain 根时跳过 pre-nav（execution.js:169-176）→ 行为随会话漂移。

## 4. 会话

优先级 `--site-session` > `OPENCLI_SITE_SESSION` > 字段 > ephemeral（execution.js:563-570）。键：persistent=`site:<site>`、ephemeral=`site:<site>:<uuid>`（:608-613）；persistent 时 keep-tab 默认 true（:622-627）。

## 5. args

运行期识别的 type 只有：`int`/`number`（Number，int 另要求整数）、`bool`/`boolean`（true/1/false/0），其余原样（execution.js:47-66）。**无 enum**，枚举用 `choices`（转换后 String 比较，:63-66）。`required` 对 `undefined|null|''` 抛 ArgumentError（:44）。`default` 仅在 undefined/null 时填充（:67）；`''` 不触发默认值。`positional:true` 注册 `<>`/`[]` 且数组序即位置序，位置参数写在具名之后只告警（validate.js:101）；非位置参数注册 `--name <value>`（required||valueRequired）或 `--name [value]`，有 default 则 `String(default)` 作默认（commanderAdapter.js:31-45）。

## 6. columns 与返回形状

数组=多行、对象=单行、标量=`[{value}]`（output.js:8-14）。columns 只作用于 table/csv/md，**json 原样输出**（:20-22）；无 columns 取首行 keys（:15）；缺键渲染为空串（:59）→ 只在表格暴露。故应 return 行对象数组、keys 与 columns 对齐。

**冲突**：审计强制 snake_case（§9-2），但 `skills/opencli-adapter-author/references/output-design.md:3-24` 仍写 camelCase；实测 `$P/clis/douyin/*.js` 的 columns 中 camelCase 数=0 → 以 snake_case 为准，该文档过期。

## 7. 运行时（IPage，types.d.ts:64-245）

导航 `goto(url,{waitUntil,settleMs})`(:65)；执行 JS `evaluate`(:69)、`evaluateOnce`(防重放 :72)、`evaluateWithArgs`(:74)；等待 `wait(n)`（秒；n≥1 时先等 DOM 稳定），或 `wait({selector|text,timeout})`、`sleep(n)` 纯 sleep（base-page.js:895-928）；点击 `click(ref)` **ref 是快照引用**(:86)；滚动 `scroll/autoScroll/scrollTo`(:180-199)；带 cookie 取 JSON `fetchJson(url,{method,headers,body,timeoutMs})`(:76-80)。`browserFetch` 非公共 API，是站点 helper（`$P/clis/douyin/_shared/browser-fetch.js:13-75`）：本质 `page.evaluate(fetch(...,{credentials:'include'}))`，受同源/CORS 约束，故须先到该域（COOKIE+domain 的 pre-nav 正是为此）；`status_code!==0` 时按文案判登录态抛 AuthRequiredError，否则 CommandExecutionError（:64-73）。

## 8. 错误与退出码（errors.js:2-12）

| 类 | 构造 | 场景 | exit |
|---|---|---|---|
| ArgumentError | (message,hint?) :79 | 参数非法 | 2 |
| EmptyResultError | (command,hint?) :94 | 合法无数据 | 66 |
| CommandExecutionError | (message,hint?) :57 | HTTP/解析/业务错 | 1 |
| AuthRequiredError | (domain,message?,hint?) :67 | 未登录/401/验证码 | 77 |
| TimeoutError | (label,seconds,hint?) :74 | 超时 | 75 |

不要直接 `new CliError`。`return []` 是 exit 0 成功，agent 无法与"无数据"区分。

## 9. convention-audit 的 7 条（convention-audit.js:3-11）

1. `silent-column-drop`(:182)：`push({`/`return {`/`=>({`/`map:{` 对象键≥2，至少一键命中 columns、至少一键不在 → 报；忽略 ok/error，跳过 `ok:false` 与命令元数据对象。
2. `camelCase-in-columns`(:77)：列名匹配 `[a-z][A-Z]`。
3. `missing-access-metadata`(:70)。
4. `silent-clamp`(:226)：行内 `Math.min(...limit...)`。
5. `silent-empty-fallback`(:236)：catch 块内 `return []`。
6. `silent-sentinel`(:247)：`??`/`||` 接 `unknown/N\/A/NA/未知/-`，该行无 `throw new`。
7. `write-without-delete-pair`(:269,:16-58)：`access:write` 名含 like/follow/subscribe/bookmark/save/create/post 而无对应撤销命令。
**范围硬事实**：审计读 `$P/cli-manifest.json`（projectRoot=包根，cli.js:96-114；源文件只从 `$P/clis/` 解析，:162-168），且该命令跳过用户目录发现（main.js:108）→ `~/.opencli/clis` 覆盖层**永不在审计范围**。实测 `opencli convention-audit douyin/inbox` = `commands:0, violations:0, ok:true`（空通过）。`--strict` 违规 exit 1。

## 10. 覆盖层与 check

- `~/.opencli/clis/<site>/<name>.js`（discovery.js:23），**不需** manifest/注册/重启：daemon 只是浏览器桥、不持有注册表（daemon.js:1-22），每条命令新进程重新发现。
- 顺序 builtin→user→plugins，`registerCommand` 同名覆盖（main.js:100-110）。
- 前提：`~/.opencli/cli-manifest.json` 不存在（存在则跳过扫描，discovery.js:107-120；本机无）；须命中 `PLUGIN_MODULE_PATTERN`（含 `cli(`，:26）；`.ts` 不加载；导入靠 `~/.opencli/node_modules/@jackwener/opencli` 软链，故必须用包导出路径（:52-90）。
- `opencli adapter check <target>`（commands/adapter.js:265 → validate.js）读**内存 registry**（能看到覆盖层），只查：参数重名(错)、无 func/pipeline(错)、缺 description、browser 无 domain、未知 pipeline 步骤、位置参数在具名后（后四为警）。实测 `adapter check douyin/inbox` = `commands:1, errors:0`。两者互补：check 验"注册得上"，audit 验"约定合规"（但对覆盖层无效）。

## 11. 四个真坑

1. access 写错=命令静默消失：注册期抛错被 `import().catch(log.warn)` 吞掉（discovery.js:180-186），随后 `adapter check <site>/<name>` 因不在 registry 返回 `commands:0, ok:true` **空通过**；用 `opencli list --site <site>` 复核。
2. `page.click(ref)` 吃快照 ref 而非选择器（types.d.ts:86）；按选择器点须在 `evaluate` 里 dispatch（`$P/clis/xianyu/im.js:65-78`）。
3. COOKIE+domain 默认 pre-nav 到域根，覆盖自定义导航；先 goto 深链的命令须 `navigateBefore:false`+`browser:true` 自理（范式 `clis/xianyu/inbox.js:21-23`；`clis/douyin/profile.js` 依赖默认 pre-nav）。
4. `silent-clamp` 只认 `limit` 字样；其他命名的 clamp 逃得过审计但仍违规。
