#!/usr/bin/env node
/**
 * autopost.mjs - 抖音群消息「到点自动发送」的队列运行时。
 *
 * 它只管三件事：什么时候该发哪条、发没发过、日志怎么记。
 * 真正发送由 `opencli douyin group-send <群名> "<文本>" [--confirm]` 负责（另一
 * 个 worker 实现），本文件只按约定契约调用它，自己不碰浏览器。
 *
 * 用法:
 *   node tools/autopost.mjs --config <path> [--commit] [--now <ISO 时间>]
 *                           [--state <path>] [--retry-pending]
 *
 * 默认是 dry-run：只挑出「到点该发」的条目，调用发送命令时不带 --confirm（那
 * 条命令自己也会 dry-run），两层保险；只有显式 --commit 才真正发送。
 *
 * 三个 `opencli douyin` 命令共用同一个暖标签，所以 --commit 时必须先抢
 * %USERPROFILE%\.opencli\dy-im.lock（与 tools\dy.ps1 / tools\digest.mjs 同一把锁、
 * 同样的 180s 等待 + >300s 判 stale），拿不到就退出 2，绝不绕锁直发。
 *
 * ---------------------------------------------------------------------------
 * 三条防重复发的硬规则（改代码/改文档都必须保留）:
 *   1) 调用发送命令【之前】先把 state 写成 pending:true 并落盘；拿到结果后再改
 *      pending:false + ok/exit。进程在发送中途崩掉，留下的只有 pending:true，
 *      不会退化成「这条没发过」，所以下一次不会自动再发一遍。
 *   2) 读到 pending:true 且 at_utc 已超过 10 分钟 => 判定「上次崩了」，绝不自动
 *      重发：打印 pending-warn，要人工确认后加 --retry-pending 才重试。
 *      宁可漏发一条，也不能重复发到几百人的群里。
 *   3) state 的每次写入都是原子的（同目录临时文件 + fsync + rename），不会留下
 *      写了一半的文件；损坏的 state 直接报错退出，不「猜」成空状态。
 * ---------------------------------------------------------------------------
 *
 * 退出码: 0 正常（含「没有到点的」）/ 1 至少一条发送失败 / 2 配置或参数错。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const MAX_TEXT_CHARS = 500;
const MAX_BATCH = 10;
const DEFAULT_GAP_SEC = 5;
const MIN_GAP_SEC = 3;
const PENDING_STALE_MS = 10 * 60 * 1000;
const DEFAULT_STATE_FILE = path.join(SCRIPT_DIR, '.autopost-state.json');
const DEFAULT_BROWSER_TIMEOUT_SEC = 110;
// Same lock as tools\dy.ps1 / tools\digest.mjs / scripts\_common.ps1: every
// `opencli douyin` command shares ONE warm `site:douyin` tab, so a send and a read
// must not overlap. autopost only takes it in --commit mode (dry-run sends nothing).
const LOCK_TIMEOUT_SEC = 180;
const LOCK_STALE_SEC = 300;
// Narrow on purpose: only exit 66 that ALSO carries an adapter cold-start hint is
// retried (same three markers as tools\dy.ps1 / tools\digest.mjs).
const COLD_START_MARKERS = ['ensureChatPage', '页面在时间预算内没准备好', '冷导航'];
// `at` / `--now` must carry an explicit zone; a naked local time is ambiguous.
const ZONE_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;

const USAGE = `tools\\autopost.mjs — 抖音群消息到点自动发送（队列运行时，默认不真发）

用法:
  node tools\\autopost.mjs --config <路径> [--commit] [--now <ISO>] [--state <路径>] [--retry-pending]

参数:
  --config <路径>     配置 JSON（必填）
  --commit            真正发送；不给则 dry-run（只打印，且调用发送命令时不带 --confirm）
  --now <ISO 时间>    假装现在是这个时间（测试用；缺省用系统时间，建议带时区）
  --state <路径>      状态文件（缺省 tools\\.autopost-state.json）
  --retry-pending     允许重试 pending:true 超过 10 分钟的条目（默认不重试）
  -h, --help          本帮助

发送契约（由 opencli 的 group-send 提供）:
  opencli douyin group-send <群名> "<文本>" [--confirm]
  不带 --confirm 时它自己 dry-run；成功 {"ok":true,"data":{...}}，失败非 0 退出码。
  冷启动（exit 66 且提示含 ensureChatPage / 页面在时间预算内没准备好 / 冷导航）
  会自动重试 1 次。--commit 下若它仍返回 dry_run:true，视为 --confirm 没透传，
  记失败（ok:false）并重试，绝不当成已发送。

锁: --commit 时先抢 %USERPROFILE%\\.opencli\\dy-im.lock（与 dy / digest 同一把锁），
  拿不到就等待（默认 180s；AUTOPOST_LOCK_TIMEOUT_SEC 可调），超时退出 2，绝不绕锁直发。
  dry-run 不碰浏览器，也不拿锁。

退出码: 0 正常（含没有到点的）/ 1 至少一条发送失败 / 2 配置或参数错、拿不到锁`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------- small utils ---

function fail2(message) {
    process.stderr.write(`[autopost] ${message}\n`);
    process.exit(2);
}

function warn(message) {
    process.stderr.write(`[autopost] 警告：${message}\n`);
}

function iso(ms) {
    return new Date(ms).toISOString();
}

function stripBom(text) {
    return String(text ?? '').replace(/^\uFEFF/, '');
}

function oneLine(value, maxChars) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    const chars = [...text];
    return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : text;
}

function quoted(value) {
    const text = String(value ?? '');
    return /[\s"]/.test(text) ? JSON.stringify(text) : text;
}

function chatty(value) {
    return JSON.stringify(oneLine(value, 160));
}

function sha256(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function ageLabel(ms) {
    if (!Number.isFinite(ms)) return '时间未知';
    if (ms < 0) return '0s';
    const sec = Math.round(ms / 1000);
    if (sec < 90) return `${sec}s`;
    const min = Math.round(sec / 60);
    if (min < 90) return `${min} 分钟`;
    return `${(min / 60).toFixed(1)} 小时`;
}

// --------------------------------------------------------------- arguments ---

function parseArgs(argv) {
    const opts = { config: null, commit: false, now: null, state: null, retryPending: false, help: false };
    for (let i = 0; i < argv.length; i += 1) {
        const raw = String(argv[i]);
        const eq = raw.indexOf('=');
        const key = eq > 0 ? raw.slice(0, eq) : raw;
        const inline = eq > 0 ? raw.slice(eq + 1) : null;
        const take = () => {
            if (inline !== null) return inline;
            if (i + 1 >= argv.length) fail2(`缺少 ${key} 的取值（--help 看用法）`);
            i += 1;
            return String(argv[i]);
        };

        if (key === '-h' || key === '--help' || key === 'help') {
            opts.help = true;
        } else if (key === '--config' || key === '-config' || key === '-c') {
            opts.config = take();
        } else if (key === '--commit' || key === '-commit') {
            opts.commit = true;
        } else if (key === '--now' || key === '-now') {
            opts.now = take();
        } else if (key === '--state' || key === '-state' || key === '-s') {
            opts.state = take();
        } else if (key === '--retry-pending' || key === '-retry-pending') {
            opts.retryPending = true;
        } else {
            fail2(`未知参数 ${raw}（--help 看用法）`);
        }
    }
    return opts;
}

function parseStamp(value, what) {
    const text = String(value ?? '').trim();
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) fail2(`${what} 不是可解析的时间：${JSON.stringify(value)}（要 ISO8601，如 2026-12-12T09:00:00+08:00）`);
    return ms;
}

// ------------------------------------------------------------------ config ---

function loadConfig(configPath) {
    const abs = path.resolve(process.cwd(), String(configPath));
    let raw;
    try {
        raw = fs.readFileSync(abs, 'utf8');
    } catch (err) {
        fail2(`读不到配置文件 ${abs}：${err && (err.code || err.message) ? err.code || err.message : err}`);
    }

    let cfg;
    try {
        cfg = JSON.parse(stripBom(raw));
    } catch (err) {
        fail2(`配置文件不是合法 JSON（${abs}）：${err && err.message ? err.message : err}`);
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) fail2(`配置文件顶层必须是对象（${abs}）`);

    const topGroup = cfg.group === undefined || cfg.group === null ? null : cfg.group;
    if (topGroup !== null && (typeof topGroup !== 'string' || !topGroup.trim())) {
        fail2('配置里的 group 必须是非空字符串（或者删掉它，改成每条 item 自带 group）');
    }

    let timezone = null;
    if (cfg.timezone !== undefined && cfg.timezone !== null) {
        if (typeof cfg.timezone !== 'string' || !cfg.timezone.trim()) fail2('配置里的 timezone 必须是非空字符串（如 "Asia/Shanghai"）');
        timezone = cfg.timezone.trim();
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: timezone });
        } catch {
            fail2(`配置里的 timezone 不是合法的 IANA 时区：${timezone}`);
        }
    }

    let minGapSec = DEFAULT_GAP_SEC;
    if (cfg.min_gap_sec !== undefined && cfg.min_gap_sec !== null) {
        const value = cfg.min_gap_sec;
        if (typeof value !== 'number' || !Number.isFinite(value)) fail2(`min_gap_sec 必须是数字（收到 ${JSON.stringify(value)}）`);
        if (value < MIN_GAP_SEC) fail2(`min_gap_sec 不能小于 ${MIN_GAP_SEC} 秒（收到 ${value}）；抖音 IM 共用暖标签，发太快会互相抢标签`);
        minGapSec = value;
    }

    if (!Array.isArray(cfg.items)) fail2('配置里的 items 必须是数组');

    const seen = new Set();
    const items = cfg.items.map((rawItem, index) => {
        const where = `items[${index}]`;
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) fail2(`${where} 必须是对象`);

        const id = rawItem.id;
        if (typeof id !== 'string' || !id.trim()) fail2(`${where}.id 必填且为非空字符串（它是防重复发的键）`);
        if (seen.has(id)) fail2(`id 重复：${JSON.stringify(id)}（id 必须全局唯一，否则发过的条目会被当成没发过）`);
        seen.add(id);

        const atRaw = rawItem.at;
        if (typeof atRaw !== 'string' || !atRaw.trim()) fail2(`${where}（id=${id}）的 at 必填且为 ISO8601 字符串`);
        if (!ZONE_SUFFIX.test(atRaw.trim())) {
            fail2(`${where}（id=${id}）的 at 必须带时区：${JSON.stringify(atRaw)}（如 2026-12-12T09:00:00+08:00）`);
        }
        const atMs = parseStamp(atRaw, `${where}（id=${id}）的 at`);

        const text = rawItem.text;
        if (typeof text !== 'string' || !text.trim()) fail2(`${where}（id=${id}）的 text 必填且不能只有空白`);
        const chars = [...text].length;
        if (chars > MAX_TEXT_CHARS) {
            fail2(`${where}（id=${id}）的 text 有 ${chars} 字，超过上限 ${MAX_TEXT_CHARS} 字；拒绝静默截断，请自己改短`);
        }

        let group = topGroup;
        if (rawItem.group !== undefined && rawItem.group !== null) {
            if (typeof rawItem.group !== 'string' || !rawItem.group.trim()) fail2(`${where}（id=${id}）的 group 必须是非空字符串`);
            group = rawItem.group;
        }
        if (!group) fail2(`${where}（id=${id}）没有群名：顶层 group 缺失，条目自己也没写 group`);

        return { id, atMs, atRaw: atRaw.trim(), text, group };
    });

    items.sort((a, b) => (a.atMs - b.atMs) || 0);
    return { timezone, minGapSec, items, source: abs };
}

// ------------------------------------------------------------------- state ---

function statePathFor(opts) {
    if (opts.state) return path.resolve(process.cwd(), String(opts.state));
    return DEFAULT_STATE_FILE;
}

function loadState(file) {
    let raw = null;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err && err.code === 'ENOENT') return { sent: {} };
        fail2(`读不到状态文件 ${file}：${err && (err.code || err.message) ? err.code || err.message : err}`);
    }
    if (!String(raw).trim()) return { sent: {} };

    let parsed;
    try {
        parsed = JSON.parse(stripBom(raw));
    } catch (err) {
        fail2(
            `状态文件不是合法 JSON（${file}）：${err && err.message ? err.message : err}\n` +
            '为免把「发过」误判成「没发过」而重复发送，这里拒绝猜测。请人工检查该文件（它有 .tmp-<pid> 备份可取）。',
        );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail2(`状态文件顶层必须是对象（${file}）`);
    if (!parsed.sent || typeof parsed.sent !== 'object' || Array.isArray(parsed.sent)) {
        // Nothing was ever recorded in a usable shape: an empty registry is the only
        // reading that cannot resurrect already-sent ids.
        parsed.sent = {};
    }
    return parsed;
}

function writeStateAtomic(file, state) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    const body = `${JSON.stringify(state, null, 2)}\n`;
    const fd = fs.openSync(tmp, 'w');
    try {
        fs.writeFileSync(fd, body, 'utf8');
        // fsync before rename: a crash right after the rename must never expose a
        // truncated registry (the rename is the only visible transition).
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

// -------------------------------------------------------------------- lock ---
// Same directory lock (and semantics) as tools\dy.ps1 / tools\digest.mjs: poll up
// to 180s, treat a >300s-old lock as stale and remove it (at most 3 times).
// AUTOPOST_LOCK_TIMEOUT_SEC exists so a scheduled run can shorten the wait, and so
// the timeout path is testable without sitting for 3 minutes.

function lockDirPath() {
    const home = process.env.USERPROFILE || os.homedir();
    return path.join(home, '.opencli', 'dy-im.lock');
}

function lockTimeoutSec() {
    const raw = Number(process.env.AUTOPOST_LOCK_TIMEOUT_SEC);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : LOCK_TIMEOUT_SEC;
}

async function acquireLock() {
    const dir = lockDirPath();
    const timeoutSec = lockTimeoutSec();
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const deadline = Date.now() + timeoutSec * 1000;
    let warned = false;
    let removals = 0;

    for (;;) {
        try {
            fs.mkdirSync(dir);
            try {
                fs.writeFileSync(
                    path.join(dir, 'owner.txt'),
                    `pid=${process.pid}\nstarted=${new Date().toISOString()}\nscript=autopost.mjs\n`,
                    'utf8',
                );
            } catch {
                /* owner.txt is best effort */
            }
            process.on('exit', () => {
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                } catch {
                    /* ignore */
                }
            });
            return dir;
        } catch (err) {
            if (err && err.code !== 'EEXIST') throw err;
        }

        let ageSec = 0;
        try {
            ageSec = (Date.now() - fs.statSync(dir).mtimeMs) / 1000;
        } catch {
            await sleep(200);
            continue;
        }

        if (ageSec > LOCK_STALE_SEC && removals < 3) {
            removals += 1;
            process.stderr.write(`[autopost] 锁已存在 ${Math.round(ageSec)}s（> ${LOCK_STALE_SEC}s），判定 stale，强删后重试：${dir}\n`);
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                /* retry below */
            }
            continue;
        }

        if (Date.now() > deadline) {
            throw new Error(
                `等待锁超时（${timeoutSec}s）：${dir}\n` +
                '另一个 dy / digest / autopost 正在使用浏览器暖标签。等它结束；确认无人使用后可手删该目录。',
            );
        }
        if (!warned) {
            process.stderr.write(`[autopost] 另一个 dy / autopost 命令正在使用浏览器暖标签，等待锁…（最多 ${timeoutSec}s）\n`);
            warned = true;
        }
        await sleep(500);
    }
}

function releaseLock(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        /* ignore */
    }
}

// -------------------------------------------------------------- eligibility ---

function classify(item, record, nowMs, retryPending) {
    if (!record) return { eligible: true, note: '' };
    if (typeof record !== 'object') {
        // A record exists but is not readable: the delivery state is unknown, so
        // never treat it as "never sent" (that would duplicate). Same escape hatch.
        return {
            eligible: retryPending,
            status: 'pending-warn',
            note: `状态记录格式异常（${JSON.stringify(record)}），无法判断发没发过；确认后加 --retry-pending`,
        };
    }

    if (record.pending === true) {
        const startedMs = Date.parse(String(record.at_utc ?? ''));
        const ageMs = Number.isFinite(startedMs) ? nowMs - startedMs : Number.POSITIVE_INFINITY;
        const when = Number.isFinite(startedMs) ? record.at_utc : '时间无法解析';
        if (retryPending) {
            return { eligible: true, note: `--retry-pending 覆盖 pending（${when} 开始，已过 ${ageLabel(ageMs)}）` };
        }
        if (!Number.isFinite(startedMs) || ageMs >= PENDING_STALE_MS) {
            // RULE 2: the previous run died mid-send. Never auto-resend.
            return {
                eligible: false,
                status: 'pending-warn',
                note: `上次调用没落结果（${when} 开始，已过 ${ageLabel(ageMs)}）；不自动重发，人工确认没发出去后加 --retry-pending`,
            };
        }
        return {
            eligible: false,
            status: 'skipped',
            note: `另一处正在发（pending 中，${when} 开始，未满 10 分钟），本次跳过`,
        };
    }

    if (record.ok === true) {
        const edited = typeof record.text_sha256 === 'string'
            && record.text_sha256.length > 0
            && record.text_sha256 !== sha256(item.text);
        return {
            eligible: false,
            status: 'skipped',
            note: edited
                ? '已发过（state ok:true），且这个 id 的 text 后来被改过；仍按已发送跳过——要发新文案请换一个新 id'
                : '已发过（state ok:true）',
        };
    }

    return { eligible: true, note: record.ok === false ? `上次发送失败（exit=${record.exit ?? '?'}），本次重试` : '' };
}

// ----------------------------------------------------------------- opencli ---

function resolveOpencli() {
    const envBin = process.env.OPENCLI_BIN && process.env.OPENCLI_BIN.trim();
    if (envBin) {
        if (/\.(mjs|cjs|js)$/i.test(envBin)) {
            // A Node stub (used in tests) is not executable on its own.
            return { cmd: process.execPath, args: [envBin] };
        }
        if (/\.ps1$/i.test(envBin)) {
            // A .ps1 stub (used in tests) needs an explicit host; Windows will not
            // execute it on its own.
            return { cmd: 'pwsh', args: ['-NoProfile', '-File', envBin] };
        }
        if (/\.(cmd|bat)$/i.test(envBin)) {
            return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', envBin] };
        }
        return { cmd: envBin, args: [] };
    }

    // The globally installed opencli runs on this same Node; its entry point sits
    // next to the node executable, which avoids cmd.exe quoting problems for group
    // names that contain spaces.
    const candidate = path.join(
        path.dirname(process.execPath),
        'node_modules',
        '@jackwener',
        'opencli',
        'dist',
        'src',
        'main.js',
    );
    if (fs.existsSync(candidate)) return { cmd: process.execPath, args: [candidate] };
    if (process.platform === 'win32') {
        return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'opencli'] };
    }
    return { cmd: 'opencli', args: [] };
}

function browserTimeoutSec() {
    const fromEnv = Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT);
    return fromEnv > 0 ? fromEnv : DEFAULT_BROWSER_TIMEOUT_SEC;
}

function parseEnvelope(text) {
    const lines = String(text ?? '').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{"ok"')) continue;
        try {
            return JSON.parse(trimmed);
        } catch {
            /* keep scanning: a later line may be the real envelope */
        }
    }
    return null;
}

function runOnce(item, confirm) {
    const target = resolveOpencli();
    const args = [...target.args, 'douyin', 'group-send', item.group, item.text];
    // Double safety: without --confirm the command itself only dry-runs.
    if (confirm) args.push('--confirm');

    const timeoutSec = browserTimeoutSec();
    const started = Date.now();
    const res = spawnSync(target.cmd, args, {
        encoding: 'utf8',
        timeout: (Math.max(60, timeoutSec) + 30) * 1000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, OPENCLI_BROWSER_COMMAND_TIMEOUT: String(timeoutSec) },
    });
    const ms = Date.now() - started;
    const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
    const code = timedOut ? 124 : Number.isInteger(res.status) ? res.status : 1;
    const raw = `${res.stdout || ''}\n${res.stderr || ''}`;
    const env = parseEnvelope(raw);

    const spawnError = timedOut ? null : res.error || null;
    const note = timedOut
        ? '超时（spawnSync 强杀；发送命令自身超时未先触发）'
        : spawnError
            ? `启动失败：${spawnError.code || ''} ${oneLine(spawnError.message || '', 120)}`.trim()
            : env && env.ok === false && env.error
                ? `${env.error.code || ''} ${oneLine(env.error.message || '', 120)}`.trim()
                : '';

    // Exit code is authoritative; when a JSON envelope is present its ok must agree.
    const ok = code === 0 && (!env || env.ok === true);
    return { ok, code, ms, env, raw, note, spawnError, timedOut };
}

function isColdStartFailure(result) {
    if (!result || result.code !== 66) return false;
    const text = String(result.raw || '').toLowerCase();
    if (!text) return false;
    return COLD_START_MARKERS.some((marker) => text.includes(marker.toLowerCase()));
}

function runSend(item, confirm) {
    let result = runOnce(item, confirm);
    let retried = false;
    if (isColdStartFailure(result)) {
        retried = true;
        process.stderr.write('[autopost] 冷启动未在预算内就绪（暖标签缺失），自动重试 1 次…\n');
        result = runOnce(item, confirm);
        if (isColdStartFailure(result)) {
            process.stderr.write(
                '[autopost] 冷启动重试后仍未就绪；先手动跑 opencli douyin inbox --window foreground 暖标签，再重试。\n',
            );
        }
    }
    return { ...result, retried };
}

// ------------------------------------------------------------------- output ---

function info(text) {
    process.stdout.write(`[autopost] ${text}\n`);
}

function printItem(item, status, extra) {
    const parts = [`[autopost] ${iso(Date.now())}`, `id=${quoted(item.id)}`, `group=${quoted(item.group)}`, `status=${status}`];
    const suffix = String(extra ?? '').trim();
    process.stdout.write(`${parts.join(' ')}${suffix ? ` ${suffix}` : ''}\n`);
}

// --------------------------------------------------------------------- main ---

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(`${USAGE}\n`);
        return 0;
    }
    if (!opts.config) fail2('缺少 --config <配置文件路径>（--help 看用法）');

    const cfg = loadConfig(opts.config);
    const nowMs = opts.now ? parseStamp(opts.now, '--now') : Date.now();
    const stateFile = statePathFor(opts);
    const state = loadState(stateFile);

    const due = cfg.items.filter((item) => item.atMs <= nowMs);
    const ready = [];
    const blocked = [];
    for (const item of due) {
        const verdict = classify(item, state.sent[item.id], nowMs, opts.retryPending);
        if (verdict.eligible) ready.push({ item, note: verdict.note || '' });
        else blocked.push({ item, status: verdict.status, note: verdict.note || '' });
    }

    info(
        `${iso(nowMs)} mode=${opts.commit ? 'commit（真发）' : 'dry-run（不发）'} ` +
        `config=${quoted(cfg.source)} state=${quoted(stateFile)} ` +
        `items=${cfg.items.length} due=${due.length} ready=${ready.length}` +
        (cfg.timezone ? ` tz=${cfg.timezone}` : ''),
    );

    for (const entry of blocked) {
        printItem(entry.item, entry.status, entry.note ? `note=${chatty(entry.note)}` : '');
        if (entry.status === 'pending-warn') {
            warn(
                `id=${entry.item.id}（群 ${entry.item.group}）上次发送没有落下结果，可能是进程崩溃。` +
                '为避免重复发到大群，本次不自动重发；确认那条没发出去后，加 --retry-pending 再跑一次。',
            );
        }
    }

    if (ready.length === 0) {
        info(due.length === 0 ? '没有到点的条目（0 次发送调用）' : '到点的条目都不用处理（0 次发送调用）');
        return 0;
    }

    if (ready.length > MAX_BATCH) {
        fail2(
            `本次到点可发 ${ready.length} 条，超过单次上限 ${MAX_BATCH} 条（防配置写错刷屏）；` +
            '已中止，没有调用任何发送命令。先拆分配置或修 at。',
        );
    }

    let failed = 0;
    let gapWaiters = 0;
    const gapMs = Math.round(cfg.minGapSec * 1000);

    // Only --commit touches the browser, so only --commit takes the shared warm-tab
    // lock; a dry-run must never block a real `dy` read behind our lock. Acquisition
    // also installs a process-exit cleanup, so every exit path releases it.
    let lock = null;
    if (opts.commit) {
        try {
            lock = await acquireLock();
        } catch (err) {
            process.stderr.write(`[autopost] ${err && err.message ? err.message : String(err)}\n`);
            process.stderr.write('[autopost] 没有拿到锁：本次一条都不发（绝不绕锁直发）。\n');
            return 2;
        }
    }

    for (const entry of ready) {
        const item = entry.item;

        if (!opts.commit) {
            // Dry-run still probes the send command, but never with --confirm: the
            // command's own dry-run is the second safety layer.
            const probe = runSend(item, false);
            const cli = probe.env && typeof probe.env === 'object' ? (probe.env.ok === true ? 'ok' : 'fail') : 'unknown';
            printItem(item, 'skipped', `note=dry-run cli=${cli} exit=${probe.code} ms=${probe.ms}`);
            if (!probe.ok) {
                warn(
                    `dry-run 探测失败（id=${item.id}）：${probe.note || '发送命令没有正常返回'}；` +
                    '加了 --commit 之后这条大概率也会失败。',
                );
            }
            continue;
        }

        if (gapWaiters > 0 && gapMs > 0) await sleep(gapMs);
        gapWaiters += 1;

        const prev = state.sent[item.id] && typeof state.sent[item.id] === 'object' ? state.sent[item.id] : {};
        const attempts = (Number(prev.attempts) || 0) + 1;
        const digest = sha256(item.text);
        const startedIso = iso(Date.now());

        // RULE 1: land pending:true BEFORE the call, so a crash mid-send can never
        // be mistaken for "never sent" (see RULE 2 for how it is recovered).
        state.sent[item.id] = {
            pending: true,
            ok: false,
            exit: null,
            at_utc: startedIso,
            group: item.group,
            text_sha256: digest,
            attempts,
        };
        writeStateAtomic(stateFile, state);

        const result = runSend(item, true);
        let ok = result.ok;
        let exitCode = result.code;
        let failNote = result.note || '发送命令返回失败';
        const record = {
            pending: false,
            ok,
            exit: exitCode,
            at_utc: iso(Date.now()),
            group: item.group,
            text_sha256: digest,
            attempts,
            started_utc: startedIso,
            ms: result.ms,
        };
        if (result.retried) record.cold_start_retry = true;
        if (result.env && result.env.data && result.env.data.dry_run === true) {
            // Under --commit a dry_run envelope means --confirm never reached the
            // command (or its implementation is broken): nothing was delivered.
            // Recording ok:true here would claim a send that never happened, so it
            // is a hard failure and the next run retries it.
            ok = false;
            if (exitCode === 0) exitCode = 1;
            failNote = 'dry_run（--confirm 未透传）';
            record.ok = false;
            record.exit = exitCode;
            record.cli_dry_run = true;
            process.stderr.write(
                '[autopost] 错误：--commit 下 group-send 仍返回 dry_run，疑似 --confirm 未透传；' +
                '本次记为失败（ok:false），下次运行会重试。\n',
            );
        }
        state.sent[item.id] = record;
        writeStateAtomic(stateFile, state);

        if (ok) {
            printItem(item, 'sent', `exit=${exitCode} ms=${result.ms}`);
        } else {
            failed += 1;
            printItem(item, 'failed', `exit=${exitCode} ms=${result.ms} note=${chatty(failNote)}`);
        }
    }

    if (lock) releaseLock(lock);

    if (failed > 0) {
        info(`本轮 ${failed} 条失败；失败条目的 state 记为 ok:false，下次运行会自动重试。`);
        return 1;
    }
    return 0;
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((err) => {
        process.stderr.write(`[autopost] ${err && err.stack ? err.stack : String(err)}\n`);
        process.exitCode = 1;
    });
