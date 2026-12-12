#!/usr/bin/env node
/**
 * archive.mjs — 抖音评论本地存档 + 检索（只读）
 *
 * 干什么：
 *   * sync  —— 取最近 N 个作品，逐个跑 `opencli douyin comments <id> --limit M -f json`，
 *              按 cid 去重后追加到 tools\.archive\comments-YYYY-MM.jsonl
 *   * query —— 在存档里按 天数 / 正文 / 昵称 / 作品 组合过滤（AND），默认表格
 *   * stats —— 存档概览：总条数、覆盖视频数、最早/最新时间、按月分文件行数
 *
 * 只读：只调 `opencli douyin videos` 和 `opencli douyin comments`，
 *       不发消息、不发评论、不点赞、不删除。
 *
 * 存档格式（UTF-8，每行一个 JSON）：
 *   {"cid","aweme_id","video_title","user","text","time","likes","replies",
 *    "ip","pinned","author_digged","archived_at"}
 *   - 去重键是 cid，跨文件全局去重（新增前先扫已有 cid 集合）
 *   - 只追加（appendFileSync），不动已有行；追加前确认文件以换行结尾，
 *     避免把半行接在旧记录后面
 *   - 按评论 time 的月份分文件；time 解析不出月份时退回 archived_at 的月份
 *
 * 并发注意：所有 `opencli douyin` 命令共用同一个暖标签，两条进程同时跑会互相抢标签。
 *   本工具**不抢** %USERPROFILE%\.opencli\dy-im.lock（它是工具不是定时任务），
 *   但检测到该锁时会往 stderr 打一行提示：别和 tools\digest.mjs 同时跑。
 *
 * 用法:
 *   node tools\archive.mjs sync  [--videos N|all] [--limit M]
 *   node tools\archive.mjs query [--days N] [--text 关键词] [--user 昵称]
 *                                [--video <aweme_id>] [--limit N]
 *                                [--export csv|json|md] [--out 路径] [--json]
 *   node tools\archive.mjs stats
 *
 * 导出（query 专用）:
 *   --export csv  RFC4180 + UTF-8 BOM，直接丢 Excel 打开不乱码
 *   --export json 等价 --json；--export md 是简单 Markdown 表格
 *   --out 路径    结果写文件；不给就打 stdout
 *
 * 退出码: 0 成功 / 1 读取失败 / 2 参数错
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVE_DIR = path.join(SCRIPT_DIR, '.archive');

const DEFAULT_VIDEOS = 3;          // sync 默认抓几个作品
const ALL_VIDEOS_LIMIT = 100;      // --videos all：适配器 videos --limit 的上限
const DEFAULT_COMMENT_LIMIT = 50;  // 每个作品取多少条评论（comments --limit 上限 500）
const MAX_COMMENT_LIMIT = 500;
const DEFAULT_QUERY_LIMIT = 50;    // query 默认输出多少条
const DEFAULT_BROWSER_TIMEOUT_SEC = 30;   // 每条 opencli 命令的浏览器预算
const SPAWN_SLACK_SEC = 30;       // spawnSync 比 opencli 自身超时多等这么久再强杀

// query 的导出格式。csv 是给 Excel 用的，列顺序固定，改这里等于改对外契约。
const QUERY_FIELDS = [
    'cid', 'aweme_id', 'video_title', 'user', 'text', 'time',
    'likes', 'replies', 'ip', 'pinned', 'author_digged', 'archived_at',
];
const EXPORT_FORMATS = ['csv', 'json', 'md'];
const CSV_BOM = '\uFEFF';          // 少了它 Excel 按本地 ANSI 解码，中文全乱
const CSV_EOL = '\r\n';            // RFC4180 要求 CRLF

const USAGE = `tools\\archive.mjs — 抖音评论本地存档 + 检索（只读）

用法:
  node tools\\archive.mjs sync  [--videos N|all] [--limit M]
  node tools\\archive.mjs query [--days N] [--text 关键词] [--user 昵称]
                                [--video <aweme_id>] [--limit N]
                                [--export csv|json|md] [--out 路径] [--json]
  node tools\\archive.mjs stats

子命令:
  sync    抓最近 N 个作品的评论，按 cid 去重后追加到存档（默认 N=${DEFAULT_VIDEOS}，M=${DEFAULT_COMMENT_LIMIT}）
  query   在存档里查；条件之间是 AND；默认按时间倒序、最多 ${DEFAULT_QUERY_LIMIT} 条
  stats   存档概览：总条数 / 覆盖视频数 / 最早最新时间 / 按月分文件行数

参数:
  --videos N|all   sync：抓最近 N 个作品（默认 ${DEFAULT_VIDEOS}）；all = 取
                   \`videos --limit ${ALL_VIDEOS_LIMIT}\`（适配器上限）
  --limit M        sync：每个作品取 M 条评论（默认 ${DEFAULT_COMMENT_LIMIT}，1~${MAX_COMMENT_LIMIT}）
                   query：最多输出 M 条（默认 ${DEFAULT_QUERY_LIMIT}）
  --days N         query：只要最近 N 天（按评论 time 字段，本地时间 YYYY-MM-DD HH:mm）
  --text 关键词    query：正文子串匹配（不区分大小写）
  --user 昵称      query：昵称子串匹配（不区分大小写）
  --video ID       query：按 aweme_id 精确匹配
  --export FMT     query：导出格式 csv / json / md
                   csv = UTF-8 BOM + RFC4180 转义（逗号/引号/换行都安全，Excel 直开不乱码）
                   json = 等价 --json；md = 简单 Markdown 表格
  --out 路径       query：结果写入该文件（相对路径按当前目录解析）；不给就打 stdout
  --json           query：等价 --export json（历史写法）
  -h, --help       本帮助

存档:
  * 目录 tools\\.archive\\，按月一个文件 comments-YYYY-MM.jsonl（UTF-8，每行一个 JSON）
  * 去重键 cid，跨文件全局去重；只追加，不改已有行
  * 字段：cid / aweme_id / video_title / user / text / time / likes / replies /
          ip / pinned / author_digged / archived_at
  * 目录已加入 .gitignore；别和 tools\\digest.mjs 同时跑（共用同一个暖标签）

导出与 Excel:
  * csv 一律带 UTF-8 BOM（\\uFEFF），否则 Excel 打开中文乱码
  * 列顺序固定：${QUERY_FIELDS.join(',')}
  * 只有含 \`,\` \`"\` 或换行的字段才加双引号，内部 \`"\` 写成 \`""\`（RFC4180）
  * 空结果也会输出表头（Excel 拿到的是空表而不是一句中文提示）

只读: 只调 \`opencli douyin videos\` 与 \`opencli douyin comments\`，
      不发消息、不发评论、不删除、不改任何远端状态。

退出码: 0 成功 / 1 读取失败 / 2 参数错（含 --days 0、--limit 0、未知子命令、
        --export 取值非法、--json 与 --export csv/md 同时给）`;

// --------------------------------------------------------------- arguments ---

function die(message, exitCode = 2) {
    process.stderr.write(`[archive] ${message}\n`);
    process.exit(exitCode);
}

function parsePositiveInt(value, flag) {
    if (!/^\d+$/.test(String(value ?? '')) || Number(value) < 1) {
        die(`${flag} 必须是正整数（收到 ${JSON.stringify(value)}）`);
    }
    return Number(value);
}

function splitFlag(raw) {
    const eq = raw.indexOf('=');
    return eq > 0
        ? { key: raw.slice(0, eq), inline: raw.slice(eq + 1) }
        : { key: raw, inline: null };
}

// 统一的取值器：支持 `--flag value` 与 `--flag=value` 两种写法。
function takeValue(argv, index, key, inline) {
    if (inline !== null) return { value: inline, next: index };
    if (index + 1 >= argv.length) die(`缺少 ${key} 的取值`);
    return { value: String(argv[index + 1]), next: index + 1 };
}

function parseSyncArgs(argv) {
    const opts = { videos: DEFAULT_VIDEOS, limit: DEFAULT_COMMENT_LIMIT, help: false };
    for (let i = 0; i < argv.length; i += 1) {
        const raw = String(argv[i]);
        const { key, inline } = splitFlag(raw);
        if (key === '-h' || key === '--help' || key === 'help') {
            opts.help = true;
        } else if (key === '--videos' || key === '-videos') {
            const taken = takeValue(argv, i, '--videos', inline);
            i = taken.next;
            opts.videos = taken.value === 'all' ? 'all' : parsePositiveInt(taken.value, '--videos');
        } else if (key === '--limit' || key === '-limit') {
            const taken = takeValue(argv, i, '--limit', inline);
            i = taken.next;
            const n = parsePositiveInt(taken.value, '--limit');
            if (n > MAX_COMMENT_LIMIT) die(`--limit 必须在 1~${MAX_COMMENT_LIMIT} 之间（收到 ${n}）`);
            opts.limit = n;
        } else {
            die(`未知参数 ${raw}（--help 看用法）`);
        }
    }
    return opts;
}

function parseQueryArgs(argv) {
    const opts = {
        days: null, text: null, user: null, video: null, limit: DEFAULT_QUERY_LIMIT,
        json: false, exportFormat: null, out: null, help: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const raw = String(argv[i]);
        const { key, inline } = splitFlag(raw);
        if (key === '-h' || key === '--help' || key === 'help') {
            opts.help = true;
        } else if (key === '--days' || key === '-days') {
            const taken = takeValue(argv, i, '--days', inline);
            i = taken.next;
            opts.days = parsePositiveInt(taken.value, '--days');
        } else if (key === '--text' || key === '-text') {
            const taken = takeValue(argv, i, '--text', inline);
            i = taken.next;
            opts.text = taken.value;
        } else if (key === '--user' || key === '-user') {
            const taken = takeValue(argv, i, '--user', inline);
            i = taken.next;
            opts.user = taken.value;
        } else if (key === '--video' || key === '-video') {
            const taken = takeValue(argv, i, '--video', inline);
            i = taken.next;
            opts.video = taken.value;
        } else if (key === '--limit' || key === '-limit') {
            const taken = takeValue(argv, i, '--limit', inline);
            i = taken.next;
            opts.limit = parsePositiveInt(taken.value, '--limit');
        } else if (key === '--json' || key === '-json') {
            opts.json = true;
        } else if (key === '--export' || key === '-export') {
            const taken = takeValue(argv, i, '--export', inline);
            i = taken.next;
            const format = String(taken.value).trim().toLowerCase();
            if (!EXPORT_FORMATS.includes(format)) {
                die(`--export 只支持 ${EXPORT_FORMATS.join(' / ')}（收到 ${JSON.stringify(taken.value)}）`);
            }
            opts.exportFormat = format;
        } else if (key === '--out' || key === '-out' || key === '--output' || key === '-output') {
            const taken = takeValue(argv, i, '--out', inline);
            i = taken.next;
            if (!String(taken.value).trim()) die('--out 的路径不能为空');
            opts.out = taken.value;
        } else {
            die(`未知参数 ${raw}（--help 看用法）`);
        }
    }

    // --json 是历史写法，等价 --export json；两种口径冲突时直接报错，
    // 不猜用户想要哪一个（否则「要 CSV 却拿到 JSON」这类事故不会有人发现）。
    if (opts.json && opts.exportFormat && opts.exportFormat !== 'json') {
        die(`--json 与 --export ${opts.exportFormat} 互斥：要 JSON 去掉 --export，要 ${opts.exportFormat} 去掉 --json`);
    }
    if (!opts.exportFormat && opts.json) opts.exportFormat = 'json';
    return opts;
}

function parseStatsArgs(argv) {
    for (const raw of argv) {
        const { key } = splitFlag(String(raw));
        if (key === '-h' || key === '--help' || key === 'help') return { help: true };
        die(`未知参数 ${raw}（stats 不接受参数；--help 看用法）`);
    }
    return { help: false };
}

// ----------------------------------------------------------------- opencli ---

function resolveOpencli() {
    const envBin = process.env.OPENCLI_BIN;
    if (envBin) {
        if (/\.ps1$/i.test(envBin)) {
            return { cmd: 'pwsh', args: ['-NoProfile', '-File', envBin] };
        }
        if (/\.(cmd|bat)$/i.test(envBin)) {
            return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', envBin] };
        }
        return { cmd: envBin, args: [] };
    }
    // 全局 opencli 跑在同一个 Node 上：直接跑入口，绕开 cmd.exe 对带空格参数的引号问题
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

// opencli 前后可能有杂行（提示、警告），只认第一条 `{"ok"` 开头的行
function parseEnvelope(text) {
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{"ok"')) continue;
        try {
            return JSON.parse(trimmed);
        } catch {
            /* 继续扫：后面可能才是真正的 envelope */
        }
    }
    return null;
}

function runCli(args, timeoutSec = DEFAULT_BROWSER_TIMEOUT_SEC) {
    const target = resolveOpencli();
    const started = Date.now();
    const res = spawnSync(target.cmd, [...target.args, ...args], {
        encoding: 'utf8',
        timeout: (Math.max(30, timeoutSec) + SPAWN_SLACK_SEC) * 1000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, OPENCLI_BROWSER_COMMAND_TIMEOUT: String(timeoutSec) },
    });
    const ms = Date.now() - started;
    const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
    const code = timedOut ? 124 : Number.isInteger(res.status) ? res.status : 1;
    const env = parseEnvelope(`${res.stdout || ''}\n${res.stderr || ''}`);
    const ok = Boolean(env && env.ok === true);
    const rows = ok && Array.isArray(env.data) ? env.data : [];
    return { args, code, ms, env, ok, rows, timedOut, spawnError: timedOut ? null : res.error || null };
}

function note(result) {
    if (result.timedOut) return `超时（${Math.round(result.ms / 1000)}s 强杀）`;
    if (result.spawnError) {
        return oneLine(['启动失败', result.spawnError.code || '', result.spawnError.message || ''].filter(Boolean).join(': '), 140);
    }
    const err = result.env && result.env.error;
    if (!err) return `exit ${result.code}`;
    return oneLine([err.code ? String(err.code) : '', err.message ? oneLine(err.message, 80) : ''].filter(Boolean).join(': '), 140);
}

// ------------------------------------------------------------------ text ---

function oneLine(value, maxChars = 0) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!maxChars || maxChars <= 0) return text;
    const chars = [...text];
    return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : text;
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

// 存档时间用带本机偏移的 ISO，例如 2026-12-12T20:10:00+08:00
function isoLocal(date = new Date()) {
    const offset = -date.getTimezoneOffset();
    const abs = Math.abs(offset);
    const sign = offset >= 0 ? '+' : '-';
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
        + `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
        + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

// 评论 time 是本地时间 "YYYY-MM-DD HH:mm"；解析不出就返回 null
function parseLocalMinute(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(value ?? '').trim());
    if (!m) return null;
    const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
    return Number.isNaN(date.getTime()) ? null : date;
}

function monthKey(record) {
    const fromTime = parseLocalMinute(record.time);
    if (fromTime) return `${fromTime.getFullYear()}-${pad2(fromTime.getMonth() + 1)}`;
    // time 是「12小时前」「昨天」这类相对文本时，按抓取月份的归档时间落盘
    const fromArchived = parseLocalMinute(record.archived_at);
    const date = fromArchived || new Date();
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

// 终端显示宽度：CJK / 全角按 2 格算，表格才对得齐
function dispWidth(text) {
    let width = 0;
    for (const ch of String(text ?? '')) {
        const code = ch.codePointAt(0);
        const wide = (code >= 0x1100 && code <= 0x115f)
            || (code >= 0x2e80 && code <= 0xa4cf)
            || (code >= 0xac00 && code <= 0xd7a3)
            || (code >= 0xf900 && code <= 0xfaff)
            || (code >= 0xfe30 && code <= 0xfe6f)
            || (code >= 0xff00 && code <= 0xff60)
            || (code >= 0xffe0 && code <= 0xffe6)
            || (code >= 0x1f300 && code <= 0x1f64f)
            || (code >= 0x1f900 && code <= 0x1f9ff);
        width += wide ? 2 : 1;
    }
    return width;
}

function fitWidth(text, width) {
    const text1 = oneLine(text);
    if (dispWidth(text1) <= width) return text1;
    let out = '';
    for (const ch of text1) {
        if (dispWidth(out + ch) > width - 1) break;
        out += ch;
    }
    return `${out}…`;
}

function padTo(text, width) {
    const fitted = fitWidth(text, width);
    return fitted + ' '.repeat(Math.max(0, width - dispWidth(fitted)));
}

// ------------------------------------------------------------------ store ---

function archiveFiles() {
    try {
        return fs.readdirSync(ARCHIVE_DIR)
            .filter((name) => /^comments-\d{4}-\d{2}\.jsonl$/.test(name))
            .sort()
            .map((name) => path.join(ARCHIVE_DIR, name));
    } catch (err) {
        if (err && err.code === 'ENOENT') return [];
        throw err;
    }
}

function loadArchive() {
    const records = [];
    const files = [];
    let badLines = 0;
    for (const file of archiveFiles()) {
        let text = '';
        try {
            text = fs.readFileSync(file, 'utf8');
        } catch (err) {
            badLines += 1;
            continue;
        }
        let count = 0;
        for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let record = null;
            try {
                record = JSON.parse(trimmed);
            } catch {
                badLines += 1;
                continue;
            }
            if (!record || typeof record !== 'object' || !record.cid) {
                badLines += 1;
                continue;
            }
            records.push(record);
            count += 1;
        }
        files.push({ file, name: path.basename(file), lines: count });
    }
    return { records, files, badLines };
}

// 追加前确认文件以换行结尾，免得新记录接在上一行末尾把旧行写坏
function ensureTrailingNewline(file) {
    let stat = null;
    try {
        stat = fs.statSync(file);
    } catch (err) {
        if (err && err.code === 'ENOENT') return;
        throw err;
    }
    if (!stat.size) return;
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, stat.size - 1);
        if (buf[0] !== 0x0a) fs.appendFileSync(file, '\n', 'utf8');
    } finally {
        fs.closeSync(fd);
    }
}

function appendRecords(records) {
    if (!records.length) return [];
    const byMonth = new Map();
    for (const record of records) {
        const key = monthKey(record);
        if (!byMonth.has(key)) byMonth.set(key, []);
        byMonth.get(key).push(record);
    }
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    const written = [];
    for (const [key, list] of [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const file = path.join(ARCHIVE_DIR, `comments-${key}.jsonl`);
        ensureTrailingNewline(file);
        fs.appendFileSync(file, `${list.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
        written.push({ file, count: list.length });
    }
    return written;
}

function warnIfBusy() {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    if (!home) return;
    const lock = path.join(home, '.opencli', 'dy-im.lock');
    if (!fs.existsSync(lock)) return;
    process.stderr.write('[archive] 提示：检测到 dy-im.lock（digest/dy 可能正在跑），'
        + '同时跑会抢同一个暖标签；本工具不等待、继续执行。\n');
}

// ------------------------------------------------------------------- sync ---

function cmdSync(opts) {
    const started = Date.now();
    warnIfBusy();

    const videosLimit = opts.videos === 'all' ? ALL_VIDEOS_LIMIT : opts.videos;
    const videosRun = runCli(['douyin', 'videos', '--limit', String(videosLimit), '-f', 'json']);
    if (!videosRun.ok) {
        process.stderr.write(`[archive] 读作品列表失败：${note(videosRun)}\n`);
        return 1;
    }
    const videos = videosRun.rows.slice(0, videosLimit);

    const existing = new Set(loadArchive().records.map((record) => String(record.cid)));
    const fresh = [];
    const failures = [];
    let skipped = 0;
    let queried = 0;
    let zeroComment = 0;

    // 严格串行：所有 opencli douyin 命令共用一个暖标签
    for (const video of videos) {
        const awemeId = String(video?.aweme_id ?? '').trim();
        if (!awemeId) {
            failures.push('作品缺少 aweme_id，已跳过');
            continue;
        }
        // comment_count=0 的作品没必要发请求
        const commentCount = Number(video?.comment_count ?? 0);
        if (Number.isFinite(commentCount) && commentCount <= 0) {
            zeroComment += 1;
            continue;
        }

        const commentsRun = runCli(['douyin', 'comments', awemeId, '--limit', String(opts.limit), '-f', 'json']);
        queried += 1;
        if (!commentsRun.ok) {
            failures.push(`comments ${awemeId} 失败：${note(commentsRun)}`);
            continue;
        }

        // 存档保留完整标题/昵称（只折叠空白），显示时再截断：存档是数据，不该有损
        const title = oneLine(video?.title);
        const archivedAt = isoLocal();
        for (const row of commentsRun.rows) {
            const cid = String(row?.cid ?? '').trim();
            if (!cid) continue;
            if (existing.has(cid)) {
                skipped += 1;
                continue;
            }
            existing.add(cid);
            fresh.push({
                cid,
                aweme_id: awemeId,
                video_title: title,
                user: oneLine(row?.user),
                text: String(row?.text ?? '').trim(),
                time: oneLine(row?.time, 32),
                likes: Number(row?.likes) || 0,
                replies: Number(row?.replies) || 0,
                ip: oneLine(row?.ip, 20),
                pinned: Boolean(row?.pinned),
                author_digged: Boolean(row?.author_digged),
                archived_at: archivedAt,
            });
        }
    }

    const written = appendRecords(fresh);
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    process.stdout.write(`新增 ${fresh.length} 条，跳过 ${skipped} 条已存在，共 ${videos.length} 个视频，耗时 ${elapsed} 秒\n`);
    if (zeroComment > 0) {
        process.stdout.write(`其中 ${zeroComment} 个作品没有评论，未发请求；实际查询 ${queried} 个作品\n`);
    }
    for (const item of written) {
        process.stdout.write(`写入 ${path.relative(SCRIPT_DIR, item.file)}（${item.count} 行）\n`);
    }
    for (const failure of failures) {
        process.stderr.write(`  ! ${failure}\n`);
    }
    return 0;
}

// ------------------------------------------------------------------ query ---

function sortKeyOf(record) {
    const parsed = parseLocalMinute(record.time);
    if (parsed) return parsed.getTime();
    const archived = Date.parse(String(record.archived_at ?? ''));
    return Number.isNaN(archived) ? 0 : archived;
}

function renderTable(records) {
    const columns = [
        { title: '#', width: 4, get: (record, index) => String(index + 1) },
        { title: 'user', width: 16, get: (record) => oneLine(record.user, 16) || '-' },
        { title: 'time', width: 16, get: (record) => oneLine(record.time, 16) || '-' },
        { title: 'video_title', width: 24, get: (record) => oneLine(record.video_title, 24) || '(无标题)' },
        { title: 'text', width: 40, get: (record) => oneLine(record.text, 40) || '（空）' },
    ];
    const lines = [columns.map((column) => padTo(column.title, column.width)).join('  ').trimEnd()];
    lines.push(columns.map((column) => '-'.repeat(column.width)).join('  '));
    records.forEach((record, index) => {
        lines.push(columns.map((column) => padTo(column.get(record, index), column.width)).join('  ').trimEnd());
    });
    return lines.join('\n');
}

// RFC4180：只有含 `,` `"` 或换行（CR/LF）的字段才加双引号，内部 `"` 翻倍。
// 不做 trim、不做 oneLine：导出是数据不是展示，正文里的换行必须原样保留。
function csvField(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function renderCsv(records) {
    const lines = [QUERY_FIELDS.map((field) => csvField(field)).join(',')];
    for (const record of records) {
        lines.push(QUERY_FIELDS.map((field) => csvField(record[field])).join(','));
    }
    // BOM 只在最开头加一次；空结果也输出表头（Excel 拿到空表，而不是一句中文提示）
    return `${CSV_BOM}${lines.join(CSV_EOL)}${CSV_EOL}`;
}

const MD_COLUMNS = [
    { title: 'time', get: (record) => record.time },
    { title: 'user', get: (record) => record.user },
    { title: 'likes', get: (record) => record.likes },
    { title: 'text', get: (record) => record.text },
    { title: 'video_title', get: (record) => record.video_title },
    { title: 'cid', get: (record) => record.cid },
];

// Markdown 表格里 `|` 会断开列，换行会断开行，两者都得先压平成一行
function mdCell(value) {
    return oneLine(value).replace(/\|/g, '\\|') || ' ';
}

function renderMarkdown(records) {
    const header = `| ${MD_COLUMNS.map((column) => column.title).join(' | ')} |`;
    const divider = `| ${MD_COLUMNS.map(() => '---').join(' | ')} |`;
    const rows = records.map((record) => `| ${MD_COLUMNS.map((column) => mdCell(column.get(record))).join(' | ')} |`);
    return [header, divider, ...rows].join('\n');
}

// 不给 --out 就打 stdout（字节原样，CSV 的 BOM 不会被吃）；给了就整份写文件。
function emitResult(text, outPath) {
    if (!outPath) {
        process.stdout.write(text);
        return;
    }
    const target = path.resolve(String(outPath));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
    process.stderr.write(`[archive] 已写入 ${target}（${Buffer.byteLength(text, 'utf8')} 字节）\n`);
}

function cmdQuery(opts) {
    const { records } = loadArchive();
    const cutoff = opts.days ? Date.now() - opts.days * 24 * 60 * 60 * 1000 : null;
    const textNeedle = opts.text ? String(opts.text).toLowerCase() : null;
    const userNeedle = opts.user ? String(opts.user).toLowerCase() : null;
    const videoNeedle = opts.video ? String(opts.video).trim() : null;

    // 同一 cid 只算一条（存档理论上不会重复，防手改/重复追加）
    const unique = new Map();
    for (const record of records) {
        const cid = String(record.cid);
        if (!unique.has(cid)) unique.set(cid, record);
    }

    let unparsedSkipped = 0;
    const matched = [];
    for (const record of unique.values()) {
        if (cutoff !== null) {
            const when = parseLocalMinute(record.time);
            if (!when) {
                unparsedSkipped += 1;
                continue;
            }
            if (when.getTime() < cutoff) continue;
        }
        if (textNeedle && !String(record.text ?? '').toLowerCase().includes(textNeedle)) continue;
        if (userNeedle && !String(record.user ?? '').toLowerCase().includes(userNeedle)) continue;
        if (videoNeedle && String(record.aweme_id ?? '').trim() !== videoNeedle) continue;
        matched.push(record);
    }

    matched.sort((a, b) => sortKeyOf(b) - sortKeyOf(a) || String(b.cid).localeCompare(String(a.cid)));
    const limited = matched.slice(0, opts.limit);

    const format = opts.exportFormat || 'table';
    if (format === 'json') {
        emitResult(`${JSON.stringify(limited, null, 2)}\n`, opts.out);
    } else if (format === 'csv') {
        emitResult(renderCsv(limited), opts.out);
    } else if (format === 'md') {
        emitResult(`${renderMarkdown(limited)}\n`, opts.out);
    } else if (!limited.length) {
        emitResult(`没有匹配的评论（存档 ${unique.size} 条）\n`, opts.out);
    } else {
        emitResult(`${renderTable(limited)}\n`, opts.out);
        const more = matched.length - limited.length;
        const parts = [`命中 ${matched.length} 条`, `显示 ${limited.length} 条`];
        if (more > 0) parts.push(`还有 ${more} 条（调大 --limit 看更多）`);
        process.stdout.write(`${parts.join(' · ')}\n`);
    }
    if (unparsedSkipped > 0) {
        process.stderr.write(`[archive] 提示：${unparsedSkipped} 条评论的 time 不是 YYYY-MM-DD HH:mm，`
            + '--days 过滤时已跳过（存档里仍在，可用 --text/--user 查）\n');
    }
    return 0;
}

// ------------------------------------------------------------------ stats ---

function cmdStats() {
    const { records, files, badLines } = loadArchive();
    const dirLabel = path.relative(SCRIPT_DIR, ARCHIVE_DIR) || '.archive';
    if (!records.length) {
        process.stdout.write(`暂无存档（${dirLabel} 为空，先跑 sync）\n`);
        return 0;
    }

    const videos = new Set();
    let earliest = null;
    let latest = null;
    for (const record of records) {
        videos.add(String(record.aweme_id ?? '').trim() || '-');
        const when = parseLocalMinute(record.time);
        if (!when) continue;
        const ms = when.getTime();
        if (earliest === null || ms < earliest.ms) earliest = { ms, text: oneLine(record.time, 16) };
        if (latest === null || ms > latest.ms) latest = { ms, text: oneLine(record.time, 16) };
    }

    process.stdout.write(`存档目录: ${dirLabel}\n`);
    process.stdout.write(`总条数: ${records.length}\n`);
    process.stdout.write(`覆盖视频: ${videos.size}\n`);
    process.stdout.write(`最早: ${earliest ? earliest.text : '-'}\n`);
    process.stdout.write(`最新: ${latest ? latest.text : '-'}\n`);
    if (badLines > 0) process.stdout.write(`无法解析的行: ${badLines}\n`);
    process.stdout.write('按月分文件:\n');
    for (const item of files) {
        process.stdout.write(`  ${item.name}  ${item.lines} 行\n`);
    }
    return 0;
}

// ------------------------------------------------------------------- main ---

function main(argv) {
    const [subcommand, ...rest] = argv;
    if (!subcommand || subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
        process.stdout.write(`${USAGE}\n`);
        return 0;
    }
    if (subcommand === 'sync') {
        const opts = parseSyncArgs(rest);
        if (opts.help) {
            process.stdout.write(`${USAGE}\n`);
            return 0;
        }
        return cmdSync(opts);
    }
    if (subcommand === 'query') {
        const opts = parseQueryArgs(rest);
        if (opts.help) {
            process.stdout.write(`${USAGE}\n`);
            return 0;
        }
        return cmdQuery(opts);
    }
    if (subcommand === 'stats') {
        const opts = parseStatsArgs(rest);
        if (opts.help) {
            process.stdout.write(`${USAGE}\n`);
            return 0;
        }
        return cmdStats();
    }
    process.stderr.write(`[archive] 未知子命令 ${JSON.stringify(subcommand)}（--help 看用法）\n`);
    return 2;
}

process.exitCode = main(process.argv.slice(2));
