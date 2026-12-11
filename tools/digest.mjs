#!/usr/bin/env node
/**
 * digest.mjs - daily Markdown digest for the Douyin IM read-only commands.
 *
 * READ-ONLY. Just runs:
 *   opencli douyin inbox -f json
 *   opencli douyin inbox --unread -f json        (exit 66 = no unread)
 *   opencli douyin group-announcements <group> -f json   (at most 3 groups)
 *
 * Nothing here sends, replies, deletes or edits anything.
 *
 * Why the digest takes the same lock as tools\dy.ps1 and scripts\*.ps1:
 * all four `opencli douyin` IM commands share ONE warm `site:douyin` browser tab
 * (siteSession:'persistent'), so two processes at once steal the tab and produce
 * bogus failures. Lock = directory %USERPROFILE%\.opencli\dy-im.lock.
 *
 * Usage:
 *   node tools/digest.mjs [--top N] [--out PATH] [--groups N]
 *   node tools/digest.mjs --help
 *
 * Exit codes: 0 ok / 1 read failure / 2 bad arguments.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const LOCK_TIMEOUT_SEC = 180;
const LOCK_STALE_SEC = 300;
const MAX_GROUPS = 3;
const DEFAULT_TOP = 5;
const DEFAULT_BROWSER_TIMEOUT_SEC = 110;

const USAGE = `tools\\digest.mjs — 抖音 IM 每日摘要（只读）

用法:
  node tools\\digest.mjs [--top N] [--out 路径] [--groups N]

参数:
  --top N      最多列多少条未读会话（默认 ${DEFAULT_TOP}）
  --out PATH   额外把 Markdown 写进文件（UTF-8）；不给则只打印到 stdout
  --groups N   最多查几个群的公告（默认 ${MAX_GROUPS}，硬上限 ${MAX_GROUPS}）
  -h, --help   本帮助

做什么:
  * 串行跑：douyin inbox → douyin inbox --unread（66 视为没有未读）
    → 每个未读群跑一次 group-announcements（最多 ${MAX_GROUPS} 个群）
  * 第一步 inbox 若遇「exit 66 + 冷启动 hint（ensureChatPage 等）」会自动重试 1 次；
    仍失败才算读取失败（其它步骤不加重试）
  * 输出三段：## 未读（N） / ## 群公告（最近） / ## 健康（每条命令的耗时与退出码）
  * 同一把目录锁 %USERPROFILE%\\.opencli\\dy-im.lock：最多等 ${LOCK_TIMEOUT_SEC}s，
    锁存在超过 ${LOCK_STALE_SEC / 60} 分钟视为 stale 强删
  * 纯只读：不发送、不回复、不改任何东西

退出码: 0 成功 / 1 读取失败 / 2 参数错`;

// --------------------------------------------------------------- arguments ---

function die(message, exitCode = 2) {
    process.stderr.write(`[digest] ${message}\n`);
    process.exit(exitCode);
}

function parsePositiveInt(value, flag) {
    if (!/^\d+$/.test(String(value ?? '')) || Number(value) < 1) {
        die(`${flag} 必须是正整数（收到 ${JSON.stringify(value)}）`);
    }
    return Number(value);
}

function parseArgs(argv) {
    const opts = { top: DEFAULT_TOP, out: null, groups: MAX_GROUPS, help: false };
    for (let i = 0; i < argv.length; i += 1) {
        const raw = String(argv[i]);
        const eq = raw.indexOf('=');
        const key = eq > 0 ? raw.slice(0, eq) : raw;
        const inline = eq > 0 ? raw.slice(eq + 1) : null;
        const take = () => {
            if (inline !== null) return inline;
            if (i + 1 >= argv.length) die(`缺少 ${key} 的取值`);
            i += 1;
            return String(argv[i]);
        };

        if (key === '-h' || key === '--help' || key === 'help') {
            opts.help = true;
        } else if (key === '--top' || key === '-top') {
            opts.top = parsePositiveInt(take(), '--top');
        } else if (key === '--out' || key === '-out' || key === '-o') {
            opts.out = take();
        } else if (key === '--groups' || key === '-groups') {
            opts.groups = Math.min(parsePositiveInt(take(), '--groups'), MAX_GROUPS);
        } else {
            die(`未知参数 ${raw}（--help 看用法）`);
        }
    }
    return opts;
}

// -------------------------------------------------------------------- lock ---

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lockPath() {
    const home = process.env.USERPROFILE || os.homedir();
    return path.join(home, '.opencli', 'dy-im.lock');
}

async function acquireLock() {
    const dir = lockPath();
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_SEC * 1000;
    let warned = false;
    let removals = 0;

    for (;;) {
        try {
            fs.mkdirSync(dir);
            try {
                fs.writeFileSync(
                    path.join(dir, 'owner.txt'),
                    `pid=${process.pid}\nstarted=${new Date().toISOString()}\nscript=digest.mjs\n`,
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
            process.stderr.write(`[digest] 锁已存在 ${Math.round(ageSec)}s（> ${LOCK_STALE_SEC}s），判定 stale，强删后重试：${dir}\n`);
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                /* retry below */
            }
            continue;
        }

        if (Date.now() > deadline) {
            throw new Error(
                `等待锁超时（${LOCK_TIMEOUT_SEC}s）：${dir}\n` +
                '另一个 dy/verify/digest 正在使用浏览器暖标签。等它结束；确认无人使用后可手删该目录。',
            );
        }
        if (!warned) {
            process.stderr.write('[digest] 另一个 dy 命令正在使用浏览器暖标签，等待锁…\n');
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

// ----------------------------------------------------------------- opencli ---

function resolveOpencli() {
    const envBin = process.env.OPENCLI_BIN;
    if (envBin) {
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
    // next to the node executable, which avoids cmd.exe argument-quoting problems
    // for group names that contain spaces.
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

function runCli(args, browserTimeoutSec) {
    const target = resolveOpencli();
    const started = Date.now();
    const res = spawnSync(target.cmd, [...target.args, ...args], {
        encoding: 'utf8',
        timeout: (Math.max(60, browserTimeoutSec) + 30) * 1000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, OPENCLI_BROWSER_COMMAND_TIMEOUT: String(browserTimeoutSec) },
    });
    const ms = Date.now() - started;
    const timedOut = res.error && res.error.code === 'ETIMEDOUT';
    const code = timedOut ? 124 : Number.isInteger(res.status) ? res.status : 1;
    const raw = `${res.stdout || ''}\n${res.stderr || ''}`;
    const env = parseEnvelope(raw);
    const rows = env && env.ok === true && Array.isArray(env.data) ? env.data : [];
    return { args, code, ms, env, rows, timedOut, raw, spawnError: timedOut ? null : res.error || null };
}

// A cold `/chat` navigation (no warm tab yet) blows the adapter's 25s budget and
// comes back as exit 66 + an ensureChatPage hint. Only that narrow shape is retried,
// and only for the digest's first call (inbox) — later steps keep the old behaviour.
const COLD_START_MARKERS = ['ensureChatPage', '页面在时间预算内没准备好', '冷导航'];

function isColdStartFailure(result) {
    if (!result || result.code !== 66) return false;
    const text = String(result.raw || '').toLowerCase();
    if (!text) return false;
    return COLD_START_MARKERS.some((marker) => text.includes(marker.toLowerCase()));
}

// ------------------------------------------------------------------ format ---

function oneLine(value, maxChars) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    const chars = [...text];
    return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : text;
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function stamp(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function seconds(ms) {
    return `${(ms / 1000).toFixed(1)}s`;
}

function healthLine(entry) {
    const label = `opencli ${entry.args.join(' ')}`;
    const parts = [`${seconds(entry.ms)}`, `exit ${entry.code}`];
    if (entry.rows > 0 || entry.counted) parts.push(`${entry.rows} 行`);
    if (entry.note) parts.push(entry.note);
    return `- ${label} — ${parts.join(' · ')}`;
}

function errorNote(result) {
    if (result.timedOut) return '超时（spawnSync 强杀；opencli 自身超时未先触发）';
    if (result.spawnError) {
        const code = result.spawnError.code || '';
        const message = result.spawnError.message || '';
        return oneLine(['启动失败', code, message].filter(Boolean).join(': '), 140);
    }
    const err = result.env && result.env.error;
    if (!err) return '';
    const code = err.code ? String(err.code) : '';
    const message = err.message ? oneLine(err.message, 80) : '';
    return oneLine([code, message].filter(Boolean).join(': '), 120);
}

// -------------------------------------------------------------------- main ---

function buildDigest(opts) {
    const browserTimeoutSec = Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT) > 0
        ? Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT)
        : DEFAULT_BROWSER_TIMEOUT_SEC;

    const health = [];
    const run = (args, counted = true) => {
        const result = runCli(args, browserTimeoutSec);
        health.push({ ...result, counted, note: errorNote(result), rows: result.rows.length });
        return result;
    };

    // First browser call of the digest: `inbox` is what warms the tab, so it is the
    // call most likely to hit the cold-start 66. Retry it exactly once; if the retry
    // fails too, fall through to the normal "read failed" digest (hint stays in 健康).
    const runFirst = (args) => {
        let result = run(args);
        if (!isColdStartFailure(result)) return result;
        process.stderr.write('[digest] 冷启动未在预算内就绪（暖标签缺失），自动重试 1 次…\n');
        result = run(args);
        if (isColdStartFailure(result)) {
            process.stderr.write(
                '[digest] 冷启动重试后仍未就绪；先手动跑 opencli douyin inbox --window foreground 暖标签。\n',
            );
        }
        return result;
    };

    const inbox = runFirst(['douyin', 'inbox', '-f', 'json']);
    const lines = [];
    lines.push(`# 抖音 IM 摘要 ${stamp(new Date())}`);
    lines.push('');

    if (!(inbox.env && inbox.env.ok === true)) {
        const why = errorNote(inbox) || '没有拿到可解析的 JSON';
        lines.push('## 未读（0）');
        lines.push(`（inbox 读取失败：${why}）`);
        lines.push('');
        lines.push('## 群公告（最近）');
        lines.push('（跳过：inbox 失败）');
        lines.push('');
        lines.push('## 健康');
        for (const h of health) lines.push(healthLine(h));
        return { body: `${lines.join('\n')}\n`, exitCode: inbox.code !== 0 ? inbox.code : 1 };
    }

    const inboxRows = inbox.rows;

    const unreadRun = run(['douyin', 'inbox', '--unread', '-f', 'json']);
    let unreadRows = [];
    let unreadSource = '';
    if (unreadRun.code === 66) {
        unreadRows = [];
        unreadSource = '没有未读';
    } else if (unreadRun.env && unreadRun.env.ok === true) {
        unreadRows = unreadRun.rows;
    } else {
        // --unread failed for a reason other than "empty": fall back to filtering
        // the full inbox, and say so instead of pretending it worked.
        unreadRows = inboxRows.filter((row) => Number(row?.unread) > 0);
        unreadSource = 'inbox --unread 失败，已改用全量会话过滤';
    }

    unreadRows = [...unreadRows].sort((a, b) => Number(b?.unread ?? 0) - Number(a?.unread ?? 0));
    const topRows = unreadRows.slice(0, opts.top);

    lines.push(`## 未读（${unreadRows.length}）`);
    if (unreadRows.length === 0) {
        lines.push(`（${unreadSource || '没有未读'}）`);
    } else {
        for (const row of topRows) {
            const name = oneLine(row?.name, 40) || '(未命名会话)';
            const k = Number(row?.unread ?? 0);
            const preview = oneLine(row?.last_message, 40) || '（无预览）';
            const time = oneLine(row?.time, 20) || '-';
            lines.push(`- ${name} · 未读 ${k} · ${preview} · ${time}`);
        }
        if (unreadRows.length > topRows.length) {
            lines.push(`- …还有 ${unreadRows.length - topRows.length} 条未读（--top 可调）`);
        }
    }
    lines.push('');

    const groups = unreadRows
        .filter((row) => String(row?.type ?? '').toLowerCase() === 'group')
        .slice(0, Math.min(opts.groups, MAX_GROUPS));

    const announcementBlocks = [];
    for (const group of groups) {
        const name = String(group?.name ?? '').trim();
        if (!name) continue;
        const result = run(['douyin', 'group-announcements', name, '-f', 'json']);
        if (result.code === 66) {
            announcementBlocks.push(`- ${oneLine(name, 30)} / （没有公告）`);
            continue;
        }
        if (!(result.env && result.env.ok === true)) {
            announcementBlocks.push(`- ${oneLine(name, 30)} / （读取失败：${errorNote(result) || `exit ${result.code}`}）`);
            continue;
        }
        const rows = result.rows.slice(0, 3);
        if (rows.length === 0) {
            announcementBlocks.push(`- ${oneLine(name, 30)} / （没有公告）`);
            continue;
        }
        for (const row of rows) {
            const publisher = oneLine(row?.publisher, 20) || '-';
            const time = oneLine(row?.time, 20) || '-';
            const text = oneLine(row?.text, 60) || '-';
            announcementBlocks.push(`- ${oneLine(name, 30)} / ${publisher} / ${time} / ${text}`);
        }
    }

    lines.push('## 群公告（最近）');
    if (groups.length === 0) {
        lines.push('（没有未读的群，跳过）');
    } else if (announcementBlocks.length === 0) {
        lines.push('（无）');
    } else {
        for (const block of announcementBlocks) lines.push(block);
    }
    lines.push('');

    lines.push('## 健康');
    for (const h of health) lines.push(healthLine(h));
    lines.push(`- 会话总数 ${inboxRows.length} · 未读 ${unreadRows.length} · 查了 ${groups.length} 个群的公告`);

    return { body: `${lines.join('\n')}\n`, exitCode: 0 };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(`${USAGE}\n`);
        return 0;
    }

    let lock = null;
    try {
        lock = await acquireLock();
    } catch (err) {
        process.stderr.write(`[digest] ${err && err.message ? err.message : String(err)}\n`);
        return 1;
    }

    try {
        const { body, exitCode } = buildDigest(opts);
        process.stdout.write(body);
        if (opts.out) {
            const target = path.resolve(opts.out);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, body, 'utf8');
            const bytes = Buffer.byteLength(body, 'utf8');
            process.stderr.write(`[digest] 已写入 ${target}（${bytes} 字节）\n`);
        }
        return exitCode;
    } finally {
        if (lock) releaseLock(lock);
    }
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((err) => {
        process.stderr.write(`[digest] ${err && err.stack ? err.stack : String(err)}\n`);
        process.exitCode = 1;
    });
