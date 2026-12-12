#!/usr/bin/env node
/**
 * bench.mjs - 抖音只读命令性能基准（可复跑的 before/after 数据）
 *
 * 用法：
 *   node tools/bench.mjs run   [--runs N] [--out <path>] [--group G] [--aweme A]
 *                              [--timeout S] [--no-warm] [--skip-comments] [--contended]
 *   node tools/bench.mjs show  [--baseline <path>]
 *   node tools/bench.mjs diff  [--baseline <path>] [--runs N] [--group G] [--aweme A]
 *                              [--timeout S] [--no-warm] [--skip-comments] [--contended]
 *
 * 退出码：0 完成 / 1 读取基线失败或全部用例失败 / 2 参数非法
 *
 * 设计约束（见 docs/BENCH.md）：
 * - 全部用例只读，硬编码白名单 + 运行时二次拦截 write 命令；
 * - 严格串行：所有 douyin 命令共用一个暖标签，并发会互相打断并污染数据；
 * - 每轮开始前先跑一次 inbox 暖标签（--no-warm 可关），并在表头上注明；
 * - 单条超时默认 40s，记 timeout 后继续下一条（同一用例不再重试）；
 * - opencli 输出可能混有升级提示等杂行，只取第一条 `{"ok"` 开头的行。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_OUT = path.join(HERE, 'bench-baseline.json');

const DEFAULT_GROUP = '示例群';
// 占位作品 ID：必须用 --aweme 指定你自己的作品（digest 的增量读法同理）。
const DEFAULT_AWEME = '7000000000000000001';
const DEFAULT_RUNS = 2;
const DEFAULT_TIMEOUT_S = 40;
const MAX_RUNS = 20;
const MIN_TIMEOUT_S = 5;
const MAX_TIMEOUT_S = 300;
// 波动阈值：同一条用例 max/min 相差超过这个百分比，说明这条数据不可信（并发争用或冷启动漂移），
// 只记进 max_spread_pct 并提示重测，不参与 environment 判定（判定看瞬时失败与并发探测）。
const SPREAD_LIMIT_PCT = 50;
// 早停用例（comments --stop-at-cid）的 known-cid 来源，与 digest.mjs 用同一份状态。
const DIGEST_STATE = path.join(HERE, '.digest-state.json');

// 写命令黑名单：任何用例参数里出现即拒绝执行（只读保证）。
const WRITE_COMMANDS = new Set([
  'group-send', 'login', 'publish', 'delete', 'update', 'draft',
]);

const HELP = `用法：
  node tools/bench.mjs run   [--runs N] [--out <path>] [--group G] [--aweme A]
                             [--timeout S] [--no-warm] [--skip-comments] [--contended]
  node tools/bench.mjs show  [--baseline <path>]
  node tools/bench.mjs diff  [--baseline <path>] [--runs N] [--group G] [--aweme A]
                             [--timeout S] [--no-warm] [--skip-comments] [--contended]

子命令：
  run    串行跑一遍基准（默认 2 轮），打印汇总表并写 JSON 基线
  show   读回基线 JSON 并打印（不跑命令）
  diff   读基线 -> 重跑 -> 输出每条 before -> after 与涨跌百分比

参数：
  --runs N         每条的运行轮数，1~${MAX_RUNS}，默认 ${DEFAULT_RUNS}
  --out <path>     run 写 JSON 的路径，默认 tools/bench-baseline.json
  --baseline <p>   show / diff 读的基线路径，默认 tools/bench-baseline.json
  --group G        群名/关键词，默认 ${DEFAULT_GROUP}（占位值，不指向任何真实会话）
                   必须用 --group 指定你自己的群名，否则 messages / group-* 用例会失败
  --aweme A        评论用例的作品 ID，默认是占位值 ${DEFAULT_AWEME}
                   必须用 --aweme 指定你自己的作品 ID 才有意义
  --timeout S      单条超时秒数，${MIN_TIMEOUT_S}~${MAX_TIMEOUT_S}，默认 ${DEFAULT_TIMEOUT_S}
  --no-warm        跳过开跑前的暖标签（数据会偏慢，表头标注「未预热」）
  --skip-comments  跳过 comments 全部用例（limit 10 / limit 50 / stop-at-cid）
                   另一个任务正在改 comments.js 时用它测剩下 6 条，避免互相打断
  --contended      手工标注本次是「有并发」环境（JSON 里 environment=contended）
                   不加时按证据自动判定：有瞬时失败或探测到并发 opencli 进程 → contended
                   单条波动 >${SPREAD_LIMIT_PCT}% 不算环境证据，只记在 max_spread_pct
                   并在表尾提示「数据不稳」，重测那一条即可（不影响 environment 判定）
  -h, --help       显示本帮助

被测命令（全部只读，严格串行）：
  inbox / inbox --unread / messages <group> / group-announcements <group>
  / group-members <group> --limit 5 / videos --limit 5
  / comments <aweme> --limit 10 / comments <aweme> --limit 50
  / comments <aweme> --limit 20 --stop-at-cid <known-cid>   ← digest 的增量读法

退出码：0 完成 / 1 基线读取失败或全部用例失败 / 2 参数非法
`;

class ArgError extends Error {}

function parseArgs(argv) {
  const opts = {
    sub: null,
    runs: DEFAULT_RUNS,
    runsGiven: false,
    out: DEFAULT_OUT,
    baseline: DEFAULT_OUT,
    group: DEFAULT_GROUP,
    groupGiven: false,
    aweme: DEFAULT_AWEME,
    awemeGiven: false,
    timeout: DEFAULT_TIMEOUT_S,
    warm: true,
    skipComments: false,
    contended: false,
  };
  const rest = [...argv];
  while (rest.length) {
    const tok = rest.shift();
    if (tok === '-h' || tok === '--help') return { help: true };
    const eq = tok.startsWith('--') && tok.includes('=') ? tok.indexOf('=') : -1;
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      if (!rest.length) throw new ArgError(`${flag} 需要一个值`);
      return rest.shift();
    };
    switch (flag) {
      case 'run':
      case 'show':
      case 'diff':
        if (opts.sub) throw new ArgError(`子命令只能给一个（已有 ${opts.sub}，又见 ${flag}）`);
        opts.sub = flag;
        break;
      case '--runs': {
        const v = take();
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > MAX_RUNS) {
          throw new ArgError(`--runs 需要 1~${MAX_RUNS} 的整数（收到 ${JSON.stringify(v)}）`);
        }
        opts.runs = n;
        opts.runsGiven = true;
        break;
      }
      case '--out':
        opts.out = path.resolve(process.cwd(), take());
        break;
      case '--baseline':
        opts.baseline = path.resolve(process.cwd(), take());
        break;
      case '--group': {
        const v = take().trim();
        if (!v || v.startsWith('-') || v.length > 64) {
          throw new ArgError(`--group 收到非法值 ${JSON.stringify(v)}`);
        }
        opts.group = v;
        opts.groupGiven = true;
        break;
      }
      case '--aweme': {
        const v = take().trim();
        if (!/^[0-9A-Za-z_-]{6,32}$/.test(v)) {
          throw new ArgError(`--aweme 需要作品 ID 或链接 slug（收到 ${JSON.stringify(v)}）`);
        }
        opts.aweme = v;
        opts.awemeGiven = true;
        break;
      }
      case '--timeout': {
        const v = take();
        const n = Number(v);
        if (!Number.isInteger(n) || n < MIN_TIMEOUT_S || n > MAX_TIMEOUT_S) {
          throw new ArgError(`--timeout 需要 ${MIN_TIMEOUT_S}~${MAX_TIMEOUT_S} 的整数秒（收到 ${JSON.stringify(v)}）`);
        }
        opts.timeout = n;
        break;
      }
      case '--no-warm':
        opts.warm = false;
        break;
      case '--skip-comments':
        opts.skipComments = true;
        break;
      case '--contended':
        opts.contended = true;
        break;
      default:
        throw new ArgError(`无法识别的参数 ${JSON.stringify(tok)}`);
    }
  }
  if (!opts.sub) return { help: true };
  return opts;
}

/** 与 tools/digest.mjs 相同的解析：只认第一条 `{"ok"` 开头的行，忽略升级提示等杂行。 */
function parseEnvelope(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{"ok"')) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      /* 继续找下一行：真正的信封可能在后面 */
    }
  }
  return null;
}

/**
 * 定位 opencli：优先直接跑全局安装的 main.js（省掉 cmd.exe 外壳与引号问题），
 * 找不到再退回 PATH 上的 opencli。
 */
function resolveOpencli() {
  const envBin = process.env.OPENCLI_BIN;
  if (envBin) return { cmd: envBin, args: [] };
  const candidate = path.join(
    path.dirname(process.execPath),
    'node_modules', '@jackwener', 'opencli', 'dist', 'src', 'main.js',
  );
  if (fs.existsSync(candidate)) return { cmd: process.execPath, args: [candidate] };
  if (process.platform === 'win32') {
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'opencli'] };
  }
  return { cmd: 'opencli', args: [] };
}

const CLI = resolveOpencli();

/**
 * 早停用例的 known-cid：与 tools/digest.mjs 读同一份状态
 * ({"seen_comments":{"<aweme>":{"max_cid_by_time":"...","seen_cids":[...]}}})。
 * digest 用 max_cid_by_time 当早停边界（上次读到的最新一条），这里沿用同一个 cid，
 * 让基准测的就是 digest 的真实调用形态。读不到就返回空，由调用方把用例记 skipped。
 */
function resolveStopCid(aweme) {
  try {
    if (!fs.existsSync(DIGEST_STATE)) {
      return { cid: '', why: '没有 tools/.digest-state.json' };
    }
    const doc = JSON.parse(fs.readFileSync(DIGEST_STATE, 'utf8'));
    const entry = doc && doc.seen_comments ? doc.seen_comments[String(aweme)] : null;
    if (!entry) return { cid: '', why: `state 里没有作品 ${aweme}` };
    const cid = String(
      entry.max_cid_by_time
      || (Array.isArray(entry.seen_cids) ? entry.seen_cids[0] : '')
      || '',
    ).trim();
    if (!/^[0-9A-Za-z_-]{6,32}$/.test(cid)) {
      return { cid: '', why: `state 里 ${aweme} 没有可用的 cid` };
    }
    return { cid, why: '' };
  } catch (err) {
    return { cid: '', why: `state 读取失败：${err.message}` };
  }
}

function buildCases(group, aweme, skipComments = false) {
  // 群命令用 --window background：foreground 会抢焦点，且 group-members 在后台窗口更稳。
  const cases = [
    { cmd: 'inbox', label: 'inbox', args: ['douyin', 'inbox', '-f', 'json'] },
    { cmd: 'inbox-unread', label: 'inbox --unread', args: ['douyin', 'inbox', '--unread', '-f', 'json'] },
    { cmd: 'messages', label: `messages (${group})`, args: ['douyin', 'messages', group, '--window', 'background', '-f', 'json'] },
    { cmd: 'group-announcements', label: `group-announcements (${group})`, args: ['douyin', 'group-announcements', group, '--window', 'background', '-f', 'json'] },
    { cmd: 'group-members', label: `group-members (${group}, limit 5)`, args: ['douyin', 'group-members', group, '--limit', '5', '--window', 'background', '-f', 'json'] },
    { cmd: 'videos', label: 'videos (limit 5)', args: ['douyin', 'videos', '--limit', '5', '-f', 'json'] },
  ];
  const { cid, why } = resolveStopCid(aweme);
  const stopCase = cid
    ? {
      cmd: 'comments-stop-at-cid',
      label: 'comments (limit 20, stop-at-cid)',
      args: ['douyin', 'comments', aweme, '--limit', '20', '--stop-at-cid', cid, '-f', 'json'],
    }
    : {
      cmd: 'comments-stop-at-cid',
      label: 'comments (limit 20, stop-at-cid)',
      args: [],
      skip: `拿不到 known-cid（${why}）`,
    };
  cases.push(
    { cmd: 'comments-10', label: 'comments (limit 10)', args: ['douyin', 'comments', aweme, '--limit', '10', '-f', 'json'] },
    { cmd: 'comments-50', label: 'comments (limit 50)', args: ['douyin', 'comments', aweme, '--limit', '50', '-f', 'json'] },
    stopCase,
  );
  const selected = skipComments ? cases.filter((c) => !c.cmd.startsWith('comments')) : cases;
  for (const c of selected) {
    const bad = c.args.find((a) => WRITE_COMMANDS.has(String(a)));
    if (bad) throw new Error(`内部错误：只读基准里出现了写命令 ${bad}`);
  }
  return selected;
}

/** 从信封里取人类可读的错误串：error 可能是字符串，也可能是 {code,message} 对象。 */
function errorText(env) {
  const raw = env ? (env.error ?? env.message) : '';
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') {
    const bits = [raw.code, raw.message].filter((v) => typeof v === 'string' && v);
    return bits.length ? bits.join(': ') : '';
  }
  return String(raw);
}

function measureOnce(c, timeoutS) {
  const started = Date.now();
  const res = spawnSync(CLI.cmd, [...CLI.args, ...c.args], {
    encoding: 'utf8',
    // 硬杀阈值比 opencli 自身的浏览器预算宽 8s，避免把正常收尾也砍掉。
    timeout: (timeoutS + 8) * 1000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, OPENCLI_BROWSER_COMMAND_TIMEOUT: String(timeoutS) },
  });
  const ms = Date.now() - started;
  const timedOut = Boolean(res.error) && res.error.code === 'ETIMEDOUT';
  const code = timedOut ? 124 : Number.isInteger(res.status) ? res.status : 1;
  const raw = `${res.stdout || ''}\n${res.stderr || ''}`;
  const env = parseEnvelope(raw);
  const okRows = env && env.ok === true && Array.isArray(env.data) ? env.data.length : null;
  const status = timedOut ? 'timeout' : code === 0 ? 'ok' : 'fail';
  const detail = env && env.ok === false ? errorText(env) : '';
  return { ms, code, rows: okRows, status, detail, raw };
}

function medianOf(times) {
  if (!times.length) return null;
  const s = [...times].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : Math.round((s[n / 2 - 1] + s[n / 2]) / 2);
}

function runCase(c, runs, timeoutS) {
  // 依赖外部状态却拿不到（例如没有 .digest-state.json 就没有 known-cid）：
  // 记 skipped 继续跑下一条，不让整轮基准失败。
  if (c.skip) {
    return {
      cmd: c.cmd,
      label: c.label,
      times_ms: [],
      min_ms: null,
      median_ms: null,
      max_ms: null,
      spread_pct: null,
      rows: null,
      exit: null,
      status: 'skipped',
      attempts: 0,
      skip_reason: c.skip,
    };
  }
  const times = [];
  let rows = null;
  let code = 0;
  let status = 'ok';
  let detail = '';
  let transient = 0;
  let attempts = 0;
  // 瞬时失败（典型：另一个任务抢同一个暖标签 -> detached_mid_command）不算
  // 性能数据，也不该把整行打成失败；预算内重试，直到拿到 runs 个有效样本。
  const budget = runs + 3;
  while (times.length < runs && attempts < budget) {
    attempts += 1;
    const r = measureOnce(c, timeoutS);
    code = r.code;
    detail = r.detail;
    if (r.status === 'ok') {
      times.push(r.ms);
      if (r.rows !== null) rows = r.rows;
      continue;
    }
    if (r.status === 'timeout') {
      status = 'timeout';
      break; // 超时不再重试，记下来接着跑下一条
    }
    transient += 1; // 失败样本不进 times_ms
  }
  if (status !== 'timeout') {
    if (times.length === 0) status = 'fail';
    else if (times.length < runs) status = 'partial';
  }
  const min = times.length ? Math.min(...times) : null;
  const max = times.length ? Math.max(...times) : null;
  // 波动：max/min 的百分比差。>SPREAD_LIMIT_PCT 说明这一轮被别的任务挤过，别拿来当基线。
  const spreadPct = times.length > 1 && min > 0 ? Math.round(((max - min) / min) * 100) : null;
  return {
    cmd: c.cmd,
    label: c.label,
    times_ms: times,
    min_ms: min,
    median_ms: medianOf(times),
    max_ms: max,
    spread_pct: spreadPct,
    rows,
    exit: times.length ? 0 : code,
    status,
    attempts,
    ...(transient ? { transient_failures: transient } : {}),
    ...(detail && status !== 'ok' ? { error: detail.slice(0, 200) } : {}),
  };
}

function runAll(cases, runs, timeoutS, warm) {
  const t0 = Date.now();
  // 跑前/跑后各探一次并发，跑的过程里靠瞬时失败兜底（探测看不到两者之间的空档）。
  const probes = [{ at: 'before', ...probePeers() }];
  let warmInfo = { ran: false };
  if (warm) {
    process.stdout.write('预热：opencli douyin inbox ... ');
    let w = measureOnce({ args: ['douyin', 'inbox', '-f', 'json'] }, timeoutS);
    let attempts = 1;
    while (w.status !== 'ok' && w.status !== 'timeout' && attempts < 3) {
      attempts += 1;
      w = measureOnce({ args: ['douyin', 'inbox', '-f', 'json'] }, timeoutS);
    }
    warmInfo = { ran: true, ms: w.ms, ok: w.status === 'ok', attempts };
    process.stdout.write(`${w.ms}ms ${w.status === 'ok' ? 'ok' : `${w.status}${w.detail ? ` (${w.detail})` : ''}`}${attempts > 1 ? ` 重试${attempts - 1}次` : ''}\n`);
  } else {
    process.stdout.write('预热：跳过（--no-warm，冷启动会计入第一条）\n');
  }
  const results = [];
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    process.stdout.write(`[${i + 1}/${cases.length}] ${c.label} ... `);
    const r = runCase(c, runs, timeoutS);
    results.push(r);
    if (r.status === 'skipped') {
      process.stdout.write(`skipped（${r.skip_reason || '依赖不可用'}）\n`);
      continue;
    }
    const rowsText = r.rows === null ? 'rows=-' : `rows=${r.rows}`;
    const retryText = r.transient_failures ? `  瞬时失败${r.transient_failures}次已重试` : '';
    const badText = r.status === 'ok' ? '' : `  ${r.status}${r.error ? `:${r.error.slice(0, 80)}` : ''}`;
    process.stdout.write(
      timesText(r.times_ms) + `  ${rowsText}  exit=${r.exit}${retryText}${badText}\n`,
    );
  }
  probes.push({ at: 'after', ...probePeers() });
  return { results, warmInfo, totalMs: Date.now() - t0, startedAt: new Date(t0).toISOString(), probes };
}

function timesText(times) {
  if (!times.length) return '无有效样本';
  if (times.length === 1) return `${times[0]}ms`;
  return `[${times.join(', ')}]ms`;
}

// ---------- 显示宽度（中文按 2 列） ----------
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    w += (cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff)
    )) ? 2 : 1;
  }
  return w;
}
const padR = (s, w) => String(s) + ' '.repeat(Math.max(0, w - dispWidth(s)));
const padL = (s, w) => ' '.repeat(Math.max(0, w - dispWidth(s))) + String(s);

function printTable(rows) {
  const head = ['命令', 'min', 'median', 'max', '行数', 'exit'];
  const widths = [Math.max(36, ...rows.map((r) => dispWidth(r[0]))), 7, 8, 7, 5, 5];
  const line = (cells) => cells.map((c, i) => (i === 0 ? padR(c, widths[0]) : padL(c, widths[i]))).join('  ');
  console.log(line(head));
  for (const r of rows) console.log(line(r));
}

function fmtNum(v) {
  return v === null || v === undefined ? '-' : String(v);
}

function tableRowsFromResults(results) {
  const mark = (r) => ({ timeout: '(T)', fail: '(F)', partial: '(P)', skipped: '(S)' }[r.status] || '');
  return results.map((r) => [
    r.label || r.cmd,
    fmtNum(r.min_ms ?? (r.times_ms?.length ? Math.min(...r.times_ms) : null)),
    fmtNum(r.median_ms ?? medianOf(r.times_ms || [])),
    fmtNum(r.max_ms ?? (r.times_ms?.length ? Math.max(...r.times_ms) : null)),
    fmtNum(r.rows),
    `${fmtNum(r.exit)}${mark(r)}`,
  ]);
}

function transientNote(results) {
  const n = results.reduce((sum, r) => sum + (r.transient_failures || 0), 0);
  if (!n) return null;
  return `本轮出现 ${n} 次瞬时失败已重试（通常是有别的任务在抢同一个暖标签），耗时只记成功的样本。`;
}

/**
 * 探测「有没有别的任务在跑 opencli」：Windows 上读 node.exe 的命令行，
 * 排除我们自己（进程 PID）和我们 spawn 出来的子进程（PPID = 我们）。
 * 瞬时失败只在真撞上时才出现，这个探测补上「撞了但恰好没失败」的空档。
 */
function probePeers() {
  if (process.platform !== 'win32') return { supported: false, pids: [] };
  const filter = [
    'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'"',
    '| Where-Object { $_.CommandLine -like \'*opencli*main.js*\'',
    `-and $_.ProcessId -ne ${process.pid}`,
    `-and $_.ParentProcessId -ne ${process.pid} }`,
    '| Select-Object -ExpandProperty ProcessId',
  ].join(' ');
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', filter], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  const pids = String(res.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const probe = { supported: true, pids };
  if (res.error) probe.error = String(res.error.message || res.error.code || 'probe failed');
  return probe;
}

/**
 * 判定这一轮跑的环境：干净（clean）还是有并发（contended）。证据只有两种：
 * - 瞬时失败（典型 detached_mid_command = 另一个任务抢了同一个暖标签）；
 * - 跑前/跑后的并发进程探测打到别的 opencli 进程。
 * 用户显式 --contended 时直接记 contended（知道有人在跑、但恰好没踩出证据）。
 * 波动（spread_pct）是「数据稳不稳」的指标，单独记，不冒充环境证据。
 */
function environmentOf(results, forced, probes = []) {
  const transients = results.reduce((sum, r) => sum + (r.transient_failures || 0), 0);
  const spreads = results.map((r) => r.spread_pct).filter((v) => typeof v === 'number');
  const maxSpread = spreads.length ? Math.max(...spreads) : null;
  const peerHits = probes.filter((p) => p && Array.isArray(p.pids) && p.pids.length);
  const peerPids = [...new Set(peerHits.flatMap((p) => p.pids))];
  const reasons = [];
  if (transients) reasons.push(`${transients} 次瞬时失败（有任务抢同一个暖标签）`);
  if (peerPids.length) reasons.push(`探测到并发 opencli 进程 ${peerPids.join('/')}`);
  if (forced) reasons.push('手工标注 --contended');
  return {
    environment: reasons.length ? 'contended' : 'clean',
    environment_reason: reasons.length
      ? reasons.join('；')
      : `无瞬时失败，跑前跑后都没有别的 opencli 进程`,
    max_spread_pct: maxSpread,
    peer_probes: probes,
    concurrency_detected: reasons.length > 0,
  };
}

/** 波动 > SPREAD_LIMIT_PCT 的用例：数据不稳（并发排队或长时间空闲后的冷启动），要重测。 */
function unstableNote(results) {
  const bad = results.filter((r) => typeof r.spread_pct === 'number' && r.spread_pct > SPREAD_LIMIT_PCT);
  if (!bad.length) return null;
  const list = bad.map((r) => `${r.label} ${r.spread_pct}%`).join('、');
  return `数据不稳：${list}（波动 >${SPREAD_LIMIT_PCT}%）——并发争用或冷启动漂移，这几条建议重测后再当结论。`;
}

function envText(doc) {
  const label = doc.environment === 'clean'
    ? '干净（clean）'
    : doc.environment === 'contended' ? '有并发（contended）' : '未标注（旧基线没有这个字段）';
  const reason = doc.environment_reason ? `  ${doc.environment_reason}` : '';
  return `环境：${label}${reason}`;
}

function warmText(warmInfo) {
  if (!warmInfo || !warmInfo.ran) return '未预热（--no-warm）';
  return `已预热（${warmInfo.ms}ms${warmInfo.ok ? '' : '，但预热失败'}）`;
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function readBaseline(file) {
  if (!fs.existsSync(file)) {
    console.error(`读不到基线：${file}\n先跑 node tools/bench.mjs run 生成。`);
    process.exit(1);
  }
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || !Array.isArray(doc.results)) throw new Error('缺少 results 数组');
    return doc;
  } catch (err) {
    console.error(`基线文件损坏：${file}（${err.message}）`);
    process.exit(1);
  }
}

function summaryHeader(doc) {
  console.log(`基线：${doc.generated_at || '?'}  group=${doc.group || '?'}  aweme=${doc.aweme || '?'}  runs=${doc.runs ?? '?'}`);
  console.log(`预热：${warmText(doc.warmup)}  ${doc.total_ms ? `总耗时 ${(doc.total_ms / 1000).toFixed(1)}s` : ''}`.trimEnd());
}

function cmdRun(opts) {
  const cases = buildCases(opts.group, opts.aweme, opts.skipComments);
  const skipText = opts.skipComments ? '，已跳过 comments 用例（--skip-comments）' : '';
  console.log(`基准：${cases.length} 条用例 × ${opts.runs} 轮，严格串行，单条超时 ${opts.timeout}s${skipText}`);
  const { results, warmInfo, totalMs, startedAt, probes } = runAll(cases, opts.runs, opts.timeout, opts.warm);
  const env = environmentOf(results, opts.contended, probes);
  const doc = {
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    group: opts.group,
    aweme: opts.aweme,
    runs: opts.runs,
    timeout_s: opts.timeout,
    skip_comments: Boolean(opts.skipComments),
    ...env,
    warmup: warmInfo,
    total_ms: totalMs,
    node: process.version,
    platform: process.platform,
    opencli: CLI.cmd === process.execPath ? 'node main.js' : CLI.cmd,
    results,
  };
  console.log('');
  console.log(envText(doc));
  console.log(`预热：${warmText(warmInfo)}    总耗时 ${(totalMs / 1000).toFixed(1)}s`);
  printTable(tableRowsFromResults(results));
  const note = transientNote(results);
  if (note) console.log(`\n${note}`);
  const shaky = unstableNote(results);
  if (shaky) console.log(`\n${shaky}`);
  const skipped = results.filter((r) => r.status === 'skipped');
  if (skipped.length) {
    console.log(`\n跳过 ${skipped.length} 条：${skipped.map((r) => `${r.label}（${r.skip_reason || '依赖不可用'}）`).join(', ')}`);
  }
  const failed = results.filter((r) => r.status !== 'ok' && r.status !== 'skipped');
  if (failed.length) {
    console.log(`\n未跑通 ${failed.length} 条：${failed.map((r) => `${r.label}[${r.status}]`).join(', ')}`);
  }
  writeJsonAtomic(opts.out, doc);
  console.log(`\n已写入 ${path.relative(process.cwd(), opts.out) || opts.out}`);
  return results.some((r) => r.status === 'ok') ? 0 : 1;
}

function cmdShow(opts) {
  const doc = readBaseline(opts.baseline);
  summaryHeader(doc);
  console.log(envText(doc));
  console.log('');
  printTable(tableRowsFromResults(doc.results));
  return 0;
}

function cmdDiff(opts) {
  const doc = readBaseline(opts.baseline);
  // 没在命令行显式给，就沿用基线里记的那一套（否则 diff 会拿默认值去比别人的基线）
  const group = opts.groupGiven ? opts.group : (doc.group || DEFAULT_GROUP);
  const aweme = opts.awemeGiven ? opts.aweme : (doc.aweme || DEFAULT_AWEME);
  const runs = opts.runsGiven ? opts.runs : (Number.isInteger(doc.runs) && doc.runs > 0 ? doc.runs : 1);
  const cases = buildCases(group, aweme, opts.skipComments);
  const before = new Map((doc.results || []).map((r) => [r.cmd, r]));

  console.log(`对比基线：${doc.generated_at || '?'}  group=${group}  aweme=${aweme}  runs=${runs}`);
  console.log(`上次基线 ${envText(doc)}`);
  const skipText = opts.skipComments ? '，已跳过 comments 用例（--skip-comments）' : '';
  console.log(`重跑 ${cases.length} 条 × ${runs} 轮，严格串行，单条超时 ${opts.timeout}s${skipText}`);
  const { results: after, warmInfo, totalMs, probes } = runAll(cases, runs, opts.timeout, opts.warm);
  const env = environmentOf(after, opts.contended, probes);
  const afterByCmd = new Map(after.map((a) => [a.cmd, a]));

  // 用并集：这次跳过的用例（或者新加的用例）也要出现在表里，否则「comments 没测」会悄悄消失。
  const order = [...new Set([
    ...after.map((a) => a.cmd),
    ...(doc.results || []).map((r) => r.cmd),
  ])];
  const deltas = [];
  for (const cmd of order) {
    const a = afterByCmd.get(cmd);
    const b = before.get(cmd);
    const bMs = b ? (b.median_ms ?? medianOf(b.times_ms || [])) : null;
    const aMs = a ? a.median_ms : null;
    const skipped = !a || a.status === 'skipped';
    let pct = null;
    if (bMs && aMs !== null) pct = ((aMs - bMs) / bMs) * 100;
    let verdict;
    if (skipped) verdict = '跳过（本次未测）';
    else if (bMs === null || aMs === null) verdict = '—';
    else if (Math.abs(pct) < 3) verdict = '持平';
    else verdict = pct > 0 ? `慢 ${pct.toFixed(1)}%` : `快 ${Math.abs(pct).toFixed(1)}%`;
    deltas.push({
      cmd,
      label: (a && a.label) || (b && b.label) || cmd,
      bMs,
      aMs,
      pct,
      verdict,
      status: a ? a.status : 'skipped',
      exit: a ? a.exit : null,
      rows: a ? a.rows : null,
    });
  }

  console.log('');
  console.log(envText(env));
  console.log(`预热：${warmText(warmInfo)}    重跑总耗时 ${(totalMs / 1000).toFixed(1)}s`);
  console.log('');
  const rows = deltas.map((d) => [
    d.label,
    fmtNum(d.bMs),
    fmtNum(d.aMs),
    d.pct === null ? '-' : `${d.pct > 0 ? '+' : ''}${d.pct.toFixed(1)}%`,
    d.verdict,
  ]);
  const widths = [Math.max(36, ...rows.map((r) => dispWidth(r[0]))), 8, 8, 9, 12];
  const head = ['命令', 'before', 'after', '变化', '结论'];
  const line = (cells) => cells.map((c, i) => (i === 0 ? padR(c, widths[0]) : padL(c, widths[i]))).join('  ');
  console.log(line(head));
  for (const r of rows) console.log(line(r));

  const slower = deltas.filter((d) => d.pct !== null && d.pct >= 3);
  const faster = deltas.filter((d) => d.pct !== null && d.pct <= -3);
  const skippedRows = deltas.filter((d) => d.status === 'skipped');
  const failed = after.filter((r) => r.status !== 'ok' && r.status !== 'skipped');
  const note = transientNote(after);
  if (note) console.log(`\n${note}`);
  const shaky = unstableNote(after);
  if (shaky) console.log(`\n${shaky}`);
  console.log('');
  console.log(`变慢 ${slower.length} 条 / 变快 ${faster.length} 条 / 跳过 ${skippedRows.length} 条 / 未跑通 ${failed.length} 条`);
  if (skippedRows.length) console.log(`跳过：${skippedRows.map((d) => d.label).join(', ')}`);
  if (failed.length) console.log(`未跑通：${failed.map((r) => `${r.label}[${r.status}]`).join(', ')}`);
  return after.some((r) => r.status === 'ok') ? 0 : 1;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgError) {
      console.error(`参数错误：${err.message}\n`);
      console.error(HELP);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  try {
    if (opts.sub === 'run') return cmdRun(opts);
    if (opts.sub === 'show') return cmdShow(opts);
    return cmdDiff(opts);
  } catch (err) {
    console.error(`基准执行失败：${err && err.stack ? err.stack : err}`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
