#!/usr/bin/env node
/**
 * digest.mjs - daily Markdown digest for the Douyin IM read-only commands.
 *
 * READ-ONLY. Just runs:
 *   opencli douyin inbox -f json
 *   opencli douyin inbox --unread -f json        (exit 66 = no unread)
 *   opencli douyin group-announcements <group> -f json   (at most 3 groups)
 *   opencli douyin videos --limit N -f json      (new-comments section)
 *   opencli douyin comments <aweme_id> --limit M -f json (one per video, serial)
 *
 * Nothing here sends, replies, deletes or edits anything.
 *
 * 「新评论」去重规则（唯一实现，别在别处复制）：
 *   - 去重键是评论 API 的 `cid`（DOM 里评论项没有 id，`cid` 稳定且唯一）。
 *   - `cid` 不在该作品的 `seen_cids` 里 → 视为新增，写进摘要。
 *   - 每个作品的 `seen_cids` 只保留最近 SEEN_CIDS_CAP(=200) 个，超出的按 `time`
 *     从旧到新丢弃。数组恒按 `time` 倒序维护（新观察到的排在前面），所以「丢弃尾部」
 *     就是「丢最旧的」。
 *   - 状态文件不存在（首次运行）→ 不判定新增，报「首次运行，无基线」，列出最新 5 条
 *     并把这次看到的 cid 全部记为基线。
 *   - 某个作品在状态里没有任何条目（首次见到，或上次抓取失败）→ 该作品的评论一律
 *     不报「新增」，只记为基线；健康段写「N 个作品首次见到（无基线）」。没有基线时
 *     把旧评论说成「新评论」是假新闻，宁可少报。
 *   - 状态条目带 `baselined`，只有 `baselined: true` 才谈得上「新增」：key 在但
 *     `seen_cids` 为空且没有 `empty_checked_at` = **基线丢失**，只重建基线、不重报
 *     （上一轮记下的边界 bug）。`baselined: true` + `seen_cids: []` + `empty_checked_at`
 *     = **已知零评论**：它后来出现的评论就是第一批评论，全部算新增。
 *   - 零评论作品（comment_count=0）在 `--comment-videos all` 下不再直接跳过：增量
 *     查询之后按 --limit 5 巡检首页，发现评论即报新增；
 *     健康段单独一行给出巡检成本（查了几个、几个有新增、预算不够跳过几个）。
 *   - 「没有新评论」是断言，只有在评论确实读成功时才能说：一个 comments 请求都没成功
 *     （或全部失败、或预算耗尽一个都没查）→ 该段标题写「## 新评论（读取失败）」，正文
 *     写「无法判断是否有新评论」，绝不写「0」或「自上次运行以来没有新评论」。
 *     部分成功、部分失败 → 正常报能读到的，并在标题下先声明「N 个作品读取失败…实际
 *     新增可能更多」。没读到 ≠ 没有。
 *   - 只有至少一个 comments 请求成功时才写状态文件（首次运行也一样）。全部失败还写
 *     状态等于把「没读到」记成「读过了」，下次会把旧评论报成新的。
 *   - 状态写入是原子的（同目录临时文件 + fsync + rename），与 tools\autopost.mjs 一致。
 *
 * Why the digest takes the same lock as tools\dy.ps1 and scripts\*.ps1:
 * all four `opencli douyin` IM commands share ONE warm `site:douyin` browser tab
 * (siteSession:'persistent'), so two processes at once steal the tab and produce
 * bogus failures. Lock = directory %USERPROFILE%\.opencli\dy-im.lock.
 *
 * Usage:
 *   node tools/digest.mjs [--top N] [--out PATH] [--groups N]
 *                         [--no-comments] [--comment-videos N] [--comment-limit M]
 *   node tools/digest.mjs --help
 *
 * Exit codes: 0 ok / 1 read failure / 2 bad arguments.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const LOCK_TIMEOUT_SEC = 180;
const LOCK_STALE_SEC = 300;
const MAX_GROUPS = 3;
const DEFAULT_TOP = 5;
const DEFAULT_BROWSER_TIMEOUT_SEC = 110;

// Whole-digest wall-clock budget. The comment phase is the only part that can run
// long (one serial `comments` call per video), so it stops starting new videos once
// this deadline is used up and says so in 健康 instead of silently truncating.
const DIGEST_BUDGET_SEC = 180;

// New-comments section.
const STATE_FILE = path.join(SCRIPT_DIR, '.digest-state.json');
const DEFAULT_COMMENT_VIDEOS = 3;
const MAX_COMMENT_VIDEOS = 10;
// --comment-videos all: ask `videos` for the whole portfolio in one call.
const ALL_VIDEOS_LIMIT = 100;
const DEFAULT_COMMENT_LIMIT = 20;
const MAX_COMMENT_LIMIT = 50;
const SEEN_CIDS_CAP = 200;      // per video, oldest dropped first
const FIRST_RUN_PREVIEW = 5;    // rows listed when there is no baseline yet
// No baseline for a video yet → read only this many comments to create one. A full
// page for a video we have never seen would report nothing as new anyway, so the
// extra requests buy nothing.
const BASELINE_COMMENT_LIMIT = 5;
// 零评论作品巡检：comment_count 是上一次 `videos` 调用的缓存值，可能滞后，所以
// 「0 评论」不能当成「不用查」。每条只抓首页这么多条——只要回来一条评论，就说明
// 自上次检查以来来了第一批评论。实测（2026-12-12 暖标签串行）9 个零评论作品
// 1.2~7.1s/条，合计 26.2s；19 个作品全量约 56s，仍在 180s 预算内，故用「全查」
// 方案而不是轮换（轮换才需要状态里记游标）。
const ZERO_COMMENT_PATROL_LIMIT = 5;
// 巡检单条上限：比全量模式的 30s 更小，免得一个慢作品吃掉整个巡检阶段。
const ZERO_COMMENT_CAP_SEC = 20;
// 启动一次巡检至少还要这么多预算，否则整段跳过（健康段说明），不半途而废。
const PATROL_MIN_BUDGET_MS = 15_000;
// Per-video hard cap in `--comment-videos all`. 早停命中时一次 `comments` 调用实测
// 1.0~1.4s；零评论作品要翻到空页，实测 1.2~7.1s。上限只是兜底，剩余预算仍会收窄它。
// 超过就跳过该作品并写进健康段——绝不静默。
const COMMENT_VIDEO_CAP_SEC = 30;

const USAGE = `tools\\digest.mjs — 抖音 IM 每日摘要（只读）

用法:
  node tools\\digest.mjs [--top N] [--out 路径] [--groups N]
                        [--no-comments] [--comment-videos N] [--comment-limit M]

参数:
  --top N             最多列多少条未读会话（默认 ${DEFAULT_TOP}）；「新评论」段也用它
                      限制最多列几条（默认 ${DEFAULT_TOP}）
  --out PATH          额外把 Markdown 写进文件（UTF-8）；不给则只打印到 stdout
  --groups N          最多查几个群的公告（默认 ${MAX_GROUPS}，硬上限 ${MAX_GROUPS}）
  --with-comments     开启「新评论」段（默认就是开的）
  --no-comments       关闭「新评论」段：不输出该段，也不产生任何 comments 请求
  --comment-videos N  只查最近 N 个作品（默认 ${DEFAULT_COMMENT_VIDEOS}，范围 1~${MAX_COMMENT_VIDEOS}）；
                      给 all 则覆盖**全部作品**（每个作品用 --stop-at-cid 早停，通常一次请求；
                      零评论作品在增量查询之后按 --limit ${ZERO_COMMENT_PATROL_LIMIT} 巡检，发现首条评论即报新增）
  --all-comments      同 --comment-videos all（覆盖全部作品）
  --comment-limit M   每个作品取多少条评论（默认 ${DEFAULT_COMMENT_LIMIT}，范围 1~${MAX_COMMENT_LIMIT}）
  -h, --help          本帮助

做什么:
  * 串行跑：douyin inbox → douyin inbox --unread（66 视为没有未读）
    → 每个未读群跑一次 group-announcements（最多 ${MAX_GROUPS} 个群）
    → （默认）douyin videos 取最近 N 个作品，逐个跑 douyin comments（严格串行）
  * 第一步 inbox 若遇「exit 66 + 冷启动 hint（ensureChatPage 等）」会自动重试 1 次；
    仍失败才算读取失败（其它步骤不加重试）
  * 输出四段：## 未读（N） / ## 群公告（最近） / ## 新评论（N｜读取失败） / ## 健康
  * 「新评论」只报自上次运行以来新增的评论：用 API 的 cid 做去重键，见 ${path.basename(STATE_FILE)}
      - 某个 cid 不在该作品的 seen_cids 里 → 视为新增
      - 每个作品只保留最近 ${SEEN_CIDS_CAP} 个 cid，超出按 time 从旧到新丢弃
      - 首次运行（无状态文件）→ 报「首次运行，无基线」并列出最新 ${FIRST_RUN_PREVIEW} 条，
        同时建立基线；状态文件写入是原子的（临时文件 + rename）
      - 某个作品没有基线（首次见到，或上次抓取失败）→ 它的评论不算新增，只记为基线，
        健康段会写「N 个作品首次见到（无基线）」
      - 只有 baselined: true 才算「有基线」；key 在但 seen_cids 为空且不是「已知零评论」
        = 基线丢失 → 只重建基线、不把旧评论重报为新增（健康段会写出来）
      - 「已知零评论」（baselined: true + seen_cids: [] + empty_checked_at）后来出现的
        评论全部算新增：第一条评论就是新闻
      - 评论一个都没读成功（全部失败，或预算耗尽一个都没查）→ 标题报「## 新评论（读取失败）」，
        不报「0」也不报「没有新评论」：没读到 ≠ 没有。此时不写状态文件（不建基线）
      - 部分成功、部分失败 → 正常报读到的，并在标题下先声明「N 个作品读取失败…实际新增可能更多」
  * comment_count 为 0 的作品：默认模式直接跳过，不发 comments 请求；--comment-videos all
    下不再跳过——增量查询之后统一巡检（--limit ${ZERO_COMMENT_PATROL_LIMIT}），第一次发现
    评论时全部报为新增（之前没有基线），并单独记一条「已知零评论」；单个作品失败只记进
    健康段，不影响整份摘要（退出码仍为 0）
  * 整体时间预算 ${DIGEST_BUDGET_SEC}s：超预算就停止后续作品，并在健康段写「预算耗尽，只查了 N 个」
  * --comment-videos all（覆盖全部作品）时的取舍：
      - 有状态的作品优先查（--stop-at-cid 早停，通常一次请求就完事），没状态的排后面建基线
      - 零评论作品巡检排在增量查询之后（核心功能优先）；剩余预算不足 ${PATROL_MIN_BUDGET_MS / 1000}s
        时整段跳过并在健康段说明，不半途而废
      - 每个作品单次上限 ${COMMENT_VIDEO_CAP_SEC}s（巡检 ${ZERO_COMMENT_CAP_SEC}s），超时跳过并记进健康段
      - 没有基线的作品只抓 ${BASELINE_COMMENT_LIMIT} 条建基线，不全量翻
      - 健康段每个作品一行，标「早停@cid前8位 / 全量 / 建基线 / 巡检」，汇总行给出
        「查了 N 个作品（M 个增量 / K 个建基线 / J 个超时跳过）」，
        另有一行「零评论作品巡检：查了 N 个，发现 M 个有新评论」
  * 同一把目录锁 %USERPROFILE%\\.opencli\\dy-im.lock：最多等 ${LOCK_TIMEOUT_SEC}s，
    锁存在超过 ${LOCK_STALE_SEC / 60} 分钟视为 stale 强删
  * 纯只读：不发送、不回复、不评论、不改任何东西

退出码: 0 成功 / 1 读取失败 / 2 参数错（含 --comment-videos / --comment-limit 超范围）`;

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

// Same as parsePositiveInt, but an out-of-range value is an argument error (exit 2)
// rather than being silently clamped: --comment-limit 99 must not quietly become 50.
function parseBoundedInt(value, flag, min, max) {
    const n = parsePositiveInt(value, flag);
    if (n < min || n > max) {
        die(`${flag} 必须在 ${min}~${max} 之间（收到 ${n}）`);
    }
    return n;
}

function parseArgs(argv) {
    const opts = {
        top: DEFAULT_TOP,
        out: null,
        groups: MAX_GROUPS,
        comments: true,
        commentVideos: DEFAULT_COMMENT_VIDEOS,
        commentLimit: DEFAULT_COMMENT_LIMIT,
        help: false,
    };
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
        } else if (key === '--with-comments' || key === '-with-comments') {
            opts.comments = true;
        } else if (key === '--no-comments' || key === '-no-comments') {
            opts.comments = false;
        } else if (key === '--comment-videos' || key === '-comment-videos') {
            const value = take();
            opts.commentVideos = String(value).trim().toLowerCase() === 'all'
                ? 'all'
                : parseBoundedInt(value, '--comment-videos', 1, MAX_COMMENT_VIDEOS);
        } else if (key === '--all-comments' || key === '-all-comments') {
            opts.commentVideos = 'all';
        } else if (key === '--comment-limit' || key === '-comment-limit') {
            opts.commentLimit = parseBoundedInt(take(), '--comment-limit', 1, MAX_COMMENT_LIMIT);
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

// "This video did not finish inside its own cap" — the per-video timeout reaches us
// two ways: opencli aborts itself on OPENCLI_BROWSER_COMMAND_TIMEOUT (exit TEMPFAIL +
// "timed out after Ns") or spawnSync kills it (ETIMEDOUT). Both mean "we do not know
// whether there were new comments", so the video is skipped and named in 健康.
function isTimeoutFailure(result) {
    if (!result) return false;
    if (result.timedOut) return true;
    if (result.spawnError && /ETIMEDOUT/i.test(String(result.spawnError.code || ''))) return true;
    return /timed out|超时|时间预算/i.test(String(result.raw || ''));
}

// ------------------------------------------------------------------- state ---
// Only used to answer one question: "which comments did I already see?".
// Shape: { seen_comments: { <aweme_id>: { max_cid_by_time, seen_cids: [],
//                                      baselined: bool, empty_checked_at: '' } }, last_run }
//   baselined        读成功过一次、基线可信（seen_cids 可以为空 = 已知零评论）
//   empty_checked_at 最近一次成功读取时确实零评论（baselined=true 且 seen_cids=[]）
// A missing/corrupt file is NOT fatal: the digest then behaves like a first run
// (reports a baseline, claims nothing is "new"), which can never invent new comments.

function emptyState() {
    return { seen_comments: {}, last_run: null };
}

// ISO with the machine's own offset, e.g. 2026-12-12T14:50:00+08:00, so a human
// comparing .digest-state.json against local logs does not have to convert UTC.
function isoLocal(date) {
    const offsetMin = -date.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
    return `${day}T${clock}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function loadDigestState(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err && err.code === 'ENOENT') return { state: emptyState(), firstRun: true, note: '' };
        return {
            state: emptyState(),
            firstRun: true,
            note: `状态文件读不到（${err && (err.code || err.message)}），按首次运行处理`,
        };
    }
    if (!String(raw).trim()) return { state: emptyState(), firstRun: true, note: '状态文件为空，按首次运行处理' };

    let parsed;
    try {
        parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    } catch {
        return { state: emptyState(), firstRun: true, note: '状态文件不是合法 JSON，按首次运行处理' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { state: emptyState(), firstRun: true, note: '状态文件顶层不是对象，按首次运行处理' };
    }
    const seen = parsed.seen_comments;
    if (!seen || typeof seen !== 'object' || Array.isArray(seen)) {
        return { state: emptyState(), firstRun: true, note: '状态文件缺少 seen_comments，按首次运行处理' };
    }
    // Sanitise: a hand-edited file must not send NaN/objects into the renderer.
    const clean = {};
    for (const [id, entry] of Object.entries(seen)) {
        if (!entry || typeof entry !== 'object') continue;
        const cids = Array.isArray(entry.seen_cids)
            ? entry.seen_cids.map((c) => String(c)).filter(Boolean)
            : [];
        clean[String(id)] = {
            max_cid_by_time: entry.max_cid_by_time ? String(entry.max_cid_by_time) : '',
            seen_cids: [...new Set(cids)].slice(0, SEEN_CIDS_CAP),
            // 旧格式没有这个字段：有 cids 的历史条目当然算有基线；空 cids 的旧条目
            // 是「基线丢失」，不能因为 key 存在就把评论重报成新增。
            baselined: typeof entry.baselined === 'boolean' ? entry.baselined : cids.length > 0,
            empty_checked_at: entry.empty_checked_at ? String(entry.empty_checked_at) : '',
        };
    }
    return { state: { seen_comments: clean, last_run: parsed.last_run || null }, firstRun: false, note: '' };
}

// Same atomic recipe as tools\autopost.mjs: shared-dir temp file, fsync, then rename.
// The rename is the only visible transition, so a crash can never leave half a file
// (and a half file would read as "no baseline", i.e. re-report nothing as new).
function writeStateAtomic(file, state) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    const body = `${JSON.stringify(state, null, 2)}\n`;
    const fd = fs.openSync(tmp, 'w');
    try {
        fs.writeFileSync(fd, body, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- comments ---

function toCid(row) {
    const cid = row && row.cid != null ? String(row.cid).trim() : '';
    return cid || '';
}

function commentTime(row) {
    return String(row?.time ?? '').trim();
}

// Store every observed cid, newest first, at most SEEN_CIDS_CAP per video, and drop
// the tail (= the oldest, because the array is kept in time-descending order).
// `freshByTime` must already be sorted newest → oldest.
function mergeSeenCids(previous, freshByTime) {
    const out = [];
    const taken = new Set();
    for (const cid of freshByTime) {
        if (!cid || taken.has(cid)) continue;
        taken.add(cid);
        out.push(cid);
    }
    for (const cid of previous || []) {
        const key = String(cid);
        if (!key || taken.has(key)) continue;
        taken.add(key);
        out.push(key);
    }
    return out.slice(0, SEEN_CIDS_CAP);
}

// The comment phase: `videos` once, then one strictly-serial `comments` call per
// video that actually has comments. Never concurrent: every `opencli douyin` call
// shares one warm tab, so parallelism would corrupt both results.
function collectNewComments({ opts, run, health, deadlineMs, digestState, firstRun }) {
    const allMode = opts.commentVideos === 'all';
    const stats = {
        videosListed: 0,
        queried: 0,
        skippedZero: 0,
        newCount: 0,
        budgetExhausted: false,
        failures: 0,
        cidless: 0,
        baselinedVideos: 0,
        baselineLostVideos: 0,  // key 在但基线丢了 → 只重建基线，不重报
        beyondWindowTotal: 0,
        stateWritten: false,
        stateNote: '',
        latestBaseline: [],
        listed: [],
        // --comment-videos all 的账本：健康段的汇总行要能看出「查了几个、怎么查的」。
        allMode,
        incrementalVideos: 0,   // 有 state → 走 --stop-at-cid（快）
        baselineRuns: 0,        // 没 state → 只抓 BASELINE_COMMENT_LIMIT 条建基线
        timedOutVideos: 0,      // 单次上限内没跑完，已跳过
        stoppedEarlyVideos: 0,  // 早停真的命中了（拿到的确实是增量）
        // 零评论作品巡检的独立账本（健康段单独一行）。
        patrol: {
            candidates: 0,      // 列表里 comment_count<=0 的作品数
            queried: 0,         // 实际发了 comments 请求的
            newVideos: 0,       // 其中有新评论的作品数
            failures: 0,        // 读取失败（已计入 stats.failures）
            timedOut: 0,        // 超时跳过
            skippedBudget: false,
        },
    };

    // 每条健康记录都能带一句「这次是怎么查的」，所以统一在调用后补。
    const annotateLast = (tag) => {
        if (!health.length) return;
        const last = health[health.length - 1];
        last.note = [last.note, tag].filter(Boolean).join(' · ');
    };

    const videosLimit = allMode ? ALL_VIDEOS_LIMIT : opts.commentVideos;
    const videosRun = run(['douyin', 'videos', '--limit', String(videosLimit), '-f', 'json']);
    if (!(videosRun.env && videosRun.env.ok === true)) {
        return { ...stats, firstRun, fatal: errorNote(videosRun) || `exit ${videosRun.code}` };
    }

    // 作品列表保持「新→旧」原顺序；全量模式下只有查询顺序会重排（增量优先）。
    const listedVideos = allMode ? videosRun.rows : videosRun.rows.slice(0, opts.commentVideos);
    stats.videosListed = listedVideos.length;
    let videos = listedVideos;

    // 增量优先：有 state 的作品一次请求就能早停（3~5s），没 state 的要建基线（更慢）。
    // 预算不够时先保证「有新增」的那部分查完 —— 这正是全量覆盖能放心的前提。
    if (allMode) {
        const hasStop = (video) => {
            const id = String(video?.aweme_id ?? '').trim();
            const prev = id ? digestState.seen_comments[id] : null;
            return Boolean(prev && String(prev.max_cid_by_time || ''));
        };
        // 稳定排序：同类作品保持作品列表的原顺序（新→旧）。
        videos = [...videos].sort((a, b) => Number(hasStop(b)) - Number(hasStop(a)));
    }

    // 零评论作品：全量模式下不再直接跳过，而是放到增量查询之后巡检（下面的 patrol 段）。
    // 默认模式（--comment-videos N）保持老语义：跳过 + 只计数。
    const zeroCommentVideos = allMode
        ? listedVideos.filter((video) => {
            const count = Number(video?.comment_count ?? 0);
            return !Number.isFinite(count) || count <= 0;
        })
        : [];
    stats.patrol.candidates = zeroCommentVideos.length;

    const nextSeen = { ...digestState.seen_comments };
    const collected = [];   // every unseen row, across videos
    const baseline = [];    // every row this run saw, for the first-run preview

    for (const video of videos) {
        const awemeId = String(video?.aweme_id ?? '').trim();
        if (!awemeId) continue;

        // comment_count 是免费的捷径，但它是上一次 `videos` 的缓存值：全量模式下
        // 0 评论的作品不再跳过，而是交给后面的巡检段（--limit 5 抓首页）。
        const commentCount = Number(video?.comment_count ?? 0);
        if (!Number.isFinite(commentCount) || commentCount <= 0) {
            if (!allMode) stats.skippedZero += 1;
            continue;
        }

        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < 20_000) {
            stats.budgetExhausted = true;
            break;
        }

        const prev = digestState.seen_comments[awemeId];
        const seenSet = new Set((prev && prev.seen_cids ? prev.seen_cids : []).map(String));
        // 只有 baselined: true 才谈得上「比上次新的评论」。下面三种情况都只重建基线、
        // 不报新增：
        //   - 从没见过这个作品（首次见到，或上次抓取失败）——旧评论不是新闻；
        //   - key 在但基线丢了（seen_cids 为空且不是「已知零评论」）——把它整批重报
        //     成新增是假新闻，这正是上一轮记下的边界 bug；
        //   - 首次运行（无状态文件）——整份摘要只报「无基线」。
        // 唯一的例外是「已知零评论」（baselined=true + seen_cids=[]）：那时回来的每一条
        // 都是它真正意义上的第一条评论，必须报出来。
        const hasBaseline = Boolean(prev) && prev.baselined === true;
        if (!prev) {
            stats.baselinedVideos += 1;
        } else if (!hasBaseline) {
            stats.baselineLostVideos += 1;
        }

        // 早停边界：上次读到的最新一条（按 time）。有它就只读「比它新的」，没有就只能建基线。
        const stopCid = hasBaseline ? String(prev.max_cid_by_time || '') : '';
        // 没有基线时只抓 BASELINE_COMMENT_LIMIT 条（首次运行报的就是最近 5 条，抓 20 条是白花时间）。
        // 这个收窄只在 --comment-videos all 下生效：默认模式（--comment-videos N）的
        // --comment-limit 语义必须保持原样，否则老调用方会静默少抓。
        const videoLimit = stopCid || !allMode ? opts.commentLimit : BASELINE_COMMENT_LIMIT;

        const args = ['douyin', 'comments', awemeId, '--limit', String(videoLimit)];
        if (stopCid) args.push('--stop-at-cid', stopCid);
        args.push('-f', 'json');

        // 全量模式下把整份预算切成每个作品的一小份：一个慢作品不许吃掉别人的时间。
        const timeoutSec = allMode
            ? Math.max(10, Math.min(COMMENT_VIDEO_CAP_SEC, Math.floor(remainingMs / 1000)))
            : Math.max(20, Math.min(
                Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT) > 0
                    ? Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT)
                    : DEFAULT_BROWSER_TIMEOUT_SEC,
                Math.floor(remainingMs / 1000),
            ));
        // No extra retry layer on purpose: the adapter already waits and retries its
        // signing hook. A failure here is reported in 健康 and the next video goes on.
        const res = run(args, true, timeoutSec);
        stats.queried += 1;

        if (stopCid) stats.incrementalVideos += 1;
        else stats.baselineRuns += 1;

        // 超时 = 没读完，不能当成「没有新评论」：跳过它，健康段写明白。
        if (isTimeoutFailure(res)) {
            stats.failures += 1;
            stats.timedOutVideos += 1;
            annotateLast(`超时跳过（>${timeoutSec}s）`);
            continue;
        }

        if (!(res.env && res.env.ok === true)) {
            stats.failures += 1;
            continue;
        }

        const rows = res.rows;
        // 早停结果只出现在行上（adapter 的汇总列，每行重复）；0 行时读不到，
        // 此时断言「本次没有新增」是安全的：请求成功且没返回任何评论。
        const stoppedEarly = rows.length > 0 && rows[0].stopped_at_known === true;
        if (stoppedEarly) stats.stoppedEarlyVideos += 1;
        annotateLast(!stopCid
            ? `建基线（--limit ${videoLimit}）`
            : rows.length === 0
                ? `早停@${String(stopCid).slice(0, 8)}（无新增）`
                : stoppedEarly
                    ? `早停@${String(stopCid).slice(0, 8)}`
                    : `早停未命中@${String(stopCid).slice(0, 8)}（全量）`);

        for (const row of rows) {
            const cid = toCid(row);
            if (!cid) {
                stats.cidless += 1;
                continue;
            }
            const item = {
                awemeId,
                cid,
                title: oneLine(video?.title, 30) || '(无标题)',
                user: oneLine(row?.user, 20) || '-',
                time: oneLine(row?.time, 20) || '-',
                text: oneLine(row?.text, 60) || '（空）',
                rawTime: commentTime(row),
            };
            baseline.push(item);
            if (hasBaseline && !seenSet.has(cid)) collected.push(item);
        }

        // Summed across every video, so it only belongs in the 健康 summary line:
        // printed under one video's list it reads as "that video has N more comments".
        // 早停时 rows[0].total 是整个视频的评论总数，差出来的那些**本来就已经看过**
        // （就是早停边界本身），说成「未抓取」会误导人去调 --comment-limit。
        const total = Number(rows[0]?.total ?? rows.length);
        if (!stoppedEarly && Number.isFinite(total) && total > rows.length) {
            stats.beyondWindowTotal += total - rows.length;
        }

        const freshByTime = [...baseline.filter((i) => i.awemeId === awemeId)]
            .sort((a, b) => String(b.rawTime).localeCompare(String(a.rawTime)))
            .map((i) => i.cid);
        const latest = freshByTime[0] || (prev && prev.max_cid_by_time) || '';
        nextSeen[awemeId] = {
            max_cid_by_time: latest,
            seen_cids: mergeSeenCids(prev ? prev.seen_cids : [], freshByTime),
            // 这次读成功 = 有可信基线。没有评论（且不是早停）就是「已知零评论」，
            // 记下时间；下次它来评论时才有依据把第一批评论报成新增。
            baselined: true,
            empty_checked_at: !stopCid && rows.length === 0 ? isoLocal(new Date()) : '',
        };
    }

    // ------------------------------------------------------------------ patrol ---
    // 零评论作品巡检：排在增量/建基线之后（核心功能优先），每条只抓首页 5 条。
    // 判断规则：
    //   - 已知零评论（baselined=true, seen_cids=[]）→ 回来的每一条都是新增；
    //   - 从没见过 → 第一次发现它有评论，同样全部报新增（之前没有基线，不是假新闻）；
    //   - 有真实基线（comment_count 缓存滞后）→ 按 cid 去重，只报比 max 新的。
    // 首次运行（无状态文件）不报新增：整份摘要只报「无基线」。
    const patrol = stats.patrol;
    for (const video of zeroCommentVideos) {
        const awemeId = String(video?.aweme_id ?? '').trim();
        if (!awemeId) continue;

        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < PATROL_MIN_BUDGET_MS) {
            patrol.skippedBudget = true;
            break;
        }

        const prev = digestState.seen_comments[awemeId];
        const baselined = Boolean(prev) && prev.baselined === true;
        const seenSet = new Set((baselined && prev.seen_cids ? prev.seen_cids : []).map(String));
        // 有真实基线说明 `videos` 的 0 是缓存滞后：按早停读增量，别把旧评论重报。
        const stopCid = baselined ? String(prev.max_cid_by_time || '') : '';

        const args = ['douyin', 'comments', awemeId, '--limit', String(ZERO_COMMENT_PATROL_LIMIT)];
        if (stopCid) args.push('--stop-at-cid', stopCid);
        args.push('-f', 'json');
        const timeoutSec = Math.max(10, Math.min(ZERO_COMMENT_CAP_SEC, Math.floor(remainingMs / 1000)));
        const res = run(args, true, timeoutSec);
        patrol.queried += 1;

        if (isTimeoutFailure(res)) {
            patrol.timedOut += 1;
            stats.failures += 1;
            annotateLast(`巡检超时跳过（>${timeoutSec}s）`);
            continue;
        }
        if (!(res.env && res.env.ok === true)) {
            patrol.failures += 1;
            stats.failures += 1;
            continue;
        }

        const rows = res.rows;
        const stoppedEarly = rows.length > 0 && rows[0].stopped_at_known === true;
        annotateLast(rows.length === 0
            ? (stopCid ? `巡检早停@${String(stopCid).slice(0, 8)}（无新增）` : '巡检：仍然没有评论')
            : stoppedEarly
                ? `巡检早停@${String(stopCid).slice(0, 8)}`
                : '巡检：发现第一批评论');

        let newForVideo = 0;
        for (const row of rows) {
            const cid = toCid(row);
            if (!cid) {
                stats.cidless += 1;
                continue;
            }
            const item = {
                awemeId,
                cid,
                title: oneLine(video?.title, 30) || '(无标题)',
                user: oneLine(row?.user, 20) || '-',
                time: oneLine(row?.time, 20) || '-',
                text: oneLine(row?.text, 60) || '（空）',
                rawTime: commentTime(row),
            };
            baseline.push(item);
            if (!firstRun && !seenSet.has(cid)) {
                collected.push(item);
                newForVideo += 1;
            }
        }
        if (newForVideo > 0) patrol.newVideos += 1;

        const total = Number(rows[0]?.total ?? rows.length);
        if (!stoppedEarly && Number.isFinite(total) && total > rows.length) {
            stats.beyondWindowTotal += total - rows.length;
        }

        const freshByTime = [...baseline.filter((i) => i.awemeId === awemeId)]
            .sort((a, b) => String(b.rawTime).localeCompare(String(a.rawTime)))
            .map((i) => i.cid);
        nextSeen[awemeId] = {
            max_cid_by_time: freshByTime[0] || (prev && prev.max_cid_by_time) || '',
            seen_cids: mergeSeenCids(prev ? prev.seen_cids : [], freshByTime),
            baselined: true,
            // 没有评论（且不是早停）才记「已知零评论」；早停到 0 行说明有旧评论。
            empty_checked_at: !stopCid && rows.length === 0 ? isoLocal(new Date()) : '',
        };
    }

    stats.latestBaseline = [...baseline]
        .sort((a, b) => String(b.rawTime).localeCompare(String(a.rawTime)))
        .slice(0, FIRST_RUN_PREVIEW);

    if (firstRun) {
        // No baseline: nothing is "new". Show the newest few and record everything
        // as seen so the very next run starts from a real baseline.
        stats.newCount = 0;
    } else {
        const unique = [];
        const seenCids = new Set();
        for (const item of collected.sort((a, b) => String(b.rawTime).localeCompare(String(a.rawTime)))) {
            if (seenCids.has(item.cid)) continue;
            seenCids.add(item.cid);
            unique.push(item);
        }
        stats.newCount = unique.length;
        stats.listed = unique.slice(0, opts.top);
    }

    // Persist only when at least one comments read actually succeeded — first run
    // included. Writing state after a total failure would record "I read these and
    // nothing was new" for comments nobody read: on the next run the un-read ones
    // come back as "new", and on a first run it silently kills the baseline forever.
    const attempted = stats.queried + patrol.queried;
    const succeeded = attempted - stats.failures;
    if (succeeded > 0) {
        try {
            writeStateAtomic(STATE_FILE, { seen_comments: nextSeen, last_run: isoLocal(new Date()) });
            stats.stateWritten = true;
        } catch (err) {
            stats.stateNote = `状态写入失败（${err && (err.code || err.message)}），下次运行会重复报同一批评论`;
        }
    } else if (attempted === 0) {
        stats.stateNote = '没有成功的 comments 请求，状态未更新';
    } else {
        stats.stateNote = 'comments 全部失败，状态未更新（避免丢基线）';
    }

    return { ...stats, firstRun, succeeded, fatal: null };
}

// What this section is allowed to claim. "自上次运行以来没有新评论" is an assertion
// about comments we read; when no comments request succeeded we read nothing, so the
// only honest headline is 「读取失败」. Returning a state name (instead of inlining the
// ifs) keeps the renderer and the 健康 summary from disagreeing.
function commentOutcome(result) {
    if (result.fatal) return 'videos-failed';
    // 巡检（零评论作品）也是一次真实的 comments 读取：只算主循环会把它当成「一个都没查」。
    const attempted = result.queried + (result.patrol ? result.patrol.queried : 0);
    const okCount = attempted - result.failures;
    if (attempted > 0 && okCount === 0) return 'all-failed';
    // Nothing was read at all, yet at least one listed video was expected to carry
    // comments (the rest were the free `comment_count == 0` skips). Either the budget
    // stopped us before the first request or the video rows had no usable aweme_id;
    // both mean "we did not look", which must never be rendered as "nothing new".
    if (attempted === 0 && result.skippedZero < result.videosListed) {
        return result.budgetExhausted ? 'not-read' : 'unreadable';
    }
    if (result.firstRun) return 'first-run';
    if (result.newCount === 0) return 'none-new';
    return 'new';
}

// Renders the 新评论 block. Keeping it next to collectNewComments means the wording
// of "first run" / "nothing new" / "read failed" lives in exactly one place.
function renderCommentSection(lines, result) {
    const outcome = commentOutcome(result);

    if (outcome === 'videos-failed') {
        // videos itself failed: there is nothing to classify, so claim no count at all.
        lines.push('## 新评论（读取失败）');
        lines.push(`（视频读取失败：${result.fatal}）`);
        lines.push('');
        return;
    }

    if (outcome === 'all-failed' || outcome === 'not-read' || outcome === 'unreadable') {
        lines.push('## 新评论（读取失败）');
        const why = outcome === 'all-failed'
            ? '（本次所有评论请求都失败，无法判断是否有新评论，见健康段）'
            : outcome === 'not-read'
                ? '（预算耗尽，一个作品都没查，无法判断是否有新评论，见健康段）'
                : '（一个作品都没读到，无法判断是否有新评论，见健康段）';
        lines.push(why);
        if (result.stateNote) lines.push(`（${result.stateNote}）`);
        lines.push('');
        return;
    }

    const okCount = (result.queried + (result.patrol ? result.patrol.queried : 0)) - result.failures;
    // Mixed run: some videos were read, some were not. The count below is only what
    // the readable ones showed, so the caveat goes first — right under the headline —
    // instead of being buried after a list that looks complete.
    const partialFailed = result.failures > 0 && okCount > 0;

    lines.push(result.firstRun ? '## 新评论（首次运行，无基线）' : `## 新评论（${result.newCount}）`);
    if (partialFailed) {
        lines.push(`（${result.failures} 个作品读取失败，其余 ${okCount} 个已检查；实际新增可能更多）`);
    }

    if (result.firstRun) {
        if (result.latestBaseline.length === 0) {
            lines.push('（首次运行，无基线；这次没读到任何评论，基线保持为空）');
        } else {
            lines.push(`（首次运行，无基线：不判定新增；下面是最近 ${result.latestBaseline.length} 条，已记为基线）`);
            for (const item of result.latestBaseline) {
                lines.push(`- ${item.title} · ${item.user} · ${item.time} · ${item.text}`);
            }
        }
    } else if (result.newCount === 0) {
        if (!partialFailed) {
            lines.push('（自上次运行以来没有新评论）');
            if (result.queried === 0 && result.skippedZero > 0) {
                lines.push(`（最近 ${result.videosListed} 个作品都没有评论，无需查询）`);
            }
        }
        // partialFailed: the caveat line above already says the readable subset showed
        // nothing new; adding 「没有新评论」 next to it would contradict itself again.
    } else {
        for (const item of result.listed) {
            lines.push(`- ${item.title} · ${item.user} · ${item.time} · ${item.text}`);
        }
        if (result.newCount > result.listed.length) {
            lines.push(`（另有 ${result.newCount - result.listed.length} 条新增未列出，--top 可调）`);
        }
        // No "N more comments not fetched" hint here: that number is summed across all
        // videos and would read as if it belonged to the list above. It is in 健康.
    }

    if (result.budgetExhausted) {
        lines.push(`（预算耗尽，只查了 ${result.queried}/${result.videosListed} 个作品）`);
    }
    if (result.stateNote) lines.push(`（${result.stateNote}）`);
    lines.push('');
}

// -------------------------------------------------------------------- main ---

function buildDigest(opts) {
    const startedMs = Date.now();
    const browserTimeoutSec = Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT) > 0
        ? Number(process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT)
        : DEFAULT_BROWSER_TIMEOUT_SEC;
    // DIGEST_BUDGET_SEC exists so the "预算耗尽" path is testable without waiting
    // three minutes (same idea as AUTOPOST_LOCK_TIMEOUT_SEC in tools\autopost.mjs).
    const budgetOverride = Number(process.env.DIGEST_BUDGET_SEC);
    const budgetSec = Number.isFinite(budgetOverride) && budgetOverride > 0 ? budgetOverride : DIGEST_BUDGET_SEC;
    const deadlineMs = startedMs + budgetSec * 1000;

    const health = [];
    const run = (args, counted = true, timeoutSec = browserTimeoutSec) => {
        const result = runCli(args, timeoutSec);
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
        // No comments requests on a dead inbox: they would burn the same broken tab
        // and the digest is already reporting a read failure.
        if (opts.comments) {
            lines.push('## 新评论（0）');
            lines.push('（跳过：inbox 失败）');
            lines.push('');
        }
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

    let commentResult = null;
    if (opts.comments) {
        const loaded = loadDigestState(STATE_FILE);
        commentResult = collectNewComments({
            opts,
            run,
            health,
            deadlineMs,
            digestState: loaded.state,
            firstRun: loaded.firstRun,
        });
        if (loaded.note && !commentResult.stateNote) commentResult.stateNote = loaded.note;
        renderCommentSection(lines, commentResult);
    }

    lines.push('## 健康');
    for (const h of health) lines.push(healthLine(h));
    lines.push(`- 会话总数 ${inboxRows.length} · 未读 ${unreadRows.length} · 查了 ${groups.length} 个群的公告`);
    if (opts.comments && commentResult) {
        if (commentResult.fatal) {
            lines.push(`- 查了 0 个作品 · 跳过 0 个零评论作品 · 新增 无法判断（videos 读取失败）`);
        } else {
            const outcome = commentOutcome(commentResult);
            // Same verdict as the 新评论 headline: no successful read means no count to
            // report here either, otherwise 健康 would contradict the section above.
            const newLabel = outcome === 'first-run'
                ? '首次运行，无基线'
                : outcome === 'all-failed'
                    ? '无法判断（评论读取失败）'
                    : outcome === 'not-read' || outcome === 'unreadable'
                        ? '无法判断（评论未读取）'
                        : `${commentResult.newCount} 条评论`;
            const beyondTail = commentResult.beyondWindowTotal > 0
                ? ` · 另有 ${commentResult.beyondWindowTotal} 条更早的评论未抓取（各视频合计，见 --comment-limit）`
                : '';
            // 全量覆盖：汇总行必须能看出「查了几个、怎么查的」，否则 19 个作品和 3 个
            // 作品会渲染成同一句话。
            const breakdown = commentResult.allMode
                ? `（${commentResult.incrementalVideos} 个增量 / ${commentResult.baselineRuns} 个建基线`
                    + ` / ${commentResult.timedOutVideos} 个超时跳过）`
                : '';
            // 全量模式下零评论作品是「巡检」不是「跳过」：跳过 0 个会掩盖真实成本。
            const zeroLabel = commentResult.allMode
                ? `零评论巡检 ${commentResult.patrol.queried} 个`
                : `跳过 ${commentResult.skippedZero} 个零评论作品`;
            lines.push(`- 查了 ${commentResult.queried} 个作品${breakdown} · ${zeroLabel} · 新增 ${newLabel}${beyondTail}`);
            if (commentResult.allMode) {
                const { patrol } = commentResult;
                const pending = Math.max(0, patrol.candidates - patrol.queried);
                const tail = patrol.skippedBudget
                    ? `（共 ${patrol.candidates} 个，预算不足还有 ${pending} 个未巡检）`
                    : patrol.timedOut > 0
                        ? `（${patrol.timedOut} 个超时跳过，见上面各条）`
                        : '';
                // 要求的那一行：巡检成本必须一眼可见，否则「查了 10 个」和「查了 19 个」
                // 在健康段里长得一模一样。
                lines.push(`- 零评论作品巡检：查了 ${patrol.queried} 个，发现 ${patrol.newVideos} 个有新评论${tail}`);
            }
            if (commentResult.budgetExhausted) {
                lines.push(
                    `- 预算耗尽：只查了 ${commentResult.queried}/${commentResult.videosListed} 个作品，`
                    + '其余未查（下次运行会先补增量）',
                );
            }
            if (commentResult.failures > 0) {
                lines.push(`- ${commentResult.failures} 个作品的评论读取失败（已跳过，见上面各条 exit code）`);
            }
            if (commentResult.baselinedVideos > 0 && !commentResult.firstRun) {
                lines.push(`- ${commentResult.baselinedVideos} 个作品首次见到（无基线），其评论已记为基线、未计入新增`);
            }
            if (commentResult.baselineLostVideos > 0) {
                lines.push(`- ${commentResult.baselineLostVideos} 个作品的基线丢失（seen_cids 为空），本次只重建基线、未把旧评论重报为新增`);
            }
            if (commentResult.cidless > 0) {
                lines.push(`- 有 ${commentResult.cidless} 条评论没有 cid，无法去重，已忽略`);
            }
            if (commentResult.stateNote) lines.push(`- 状态：${commentResult.stateNote}`);
        }
    }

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
