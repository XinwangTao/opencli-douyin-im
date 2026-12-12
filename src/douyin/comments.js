// douyin comments — 读视频评论（只读）。
//
// 接口：GET https://www.douyin.com/aweme/v1/web/comment/list/
//   ?aweme_id=<id>&count=50&cursor=<n>&aid=6383
//
// 三条必须守住的实测事实（见 tmp/douyin-im/I-comment-read.md）：
//   1) 签名（msToken / a_bogus）由页面 mssdk 自动补，所以只能在已登录的
//      www.douyin.com 页面内用 page.evaluate 里的 fetch 打；从 Node 直接打会被风控。
//   2) 没走页面钩子的请求会返回 HTTP 200 + 空 body，看起来和「这个视频没有评论」
//      一模一样 —— 空 body 必须判成错误，不能当成 0 条。
//   3) 不存在的 aweme_id 也返回 status_code:0 / total:0 / comments:null，
//      所以「0 条评论」要靠 detail 接口先确认视频存在，才能安全地当成合法结果。
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    buildAwemeProbeEvaluate,
    buildCommentPageEvaluate,
    buildDouyinVideoUrl,
    COMMENT_BUDGET_MS,
    COMMENT_DEFAULT_LIMIT,
    COMMENT_MAX_LIMIT,
    COMMENT_MAX_PAGES,
    COMMENT_PAGE_GAP_MS,
    COMMENT_PAGE_SIZE,
    COMMENT_SIGN_HINT,
    DOUYIN_WEB_ORIGIN,
    normalizeLimit,
    requireEvaluateObject,
} from './im.js';

const VIDEO_PATH = /^\/(?:share\/)?(?:video|note)\/(\d+)\/?$/;
const HOSTS = new Set(['douyin.com', 'www.douyin.com', 'v.douyin.com', 'www.iesdouyin.com', 'iesdouyin.com']);
// Any of these means the browser carries a real douyin login; without them every
// signed endpoint answers like a logged-out visitor.
const SESSION_COOKIES = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'];
const AUTH_LIKE = /登录|登陆|login|verify|验证|captcha|forbidden|permission/i;
// Same opt-in switch as im.js: page-by-page traces to stderr, never to stdout, so
// `-f json` stays machine-clean. A short `--all` is otherwise indistinguishable
// from "the server stopped answering with rows".
const DEBUG_TIMING = (() => {
    try {
        return process.env.OPENCLI_DY_DEBUG === '1';
    } catch {
        return false;
    }
})();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Signature readiness + one retry ─────────────────────────────────────────
// Measured on a live page (2026-12), same URL, same cookies, one process:
//   * `window.fetch` (douyin's byted SDK wrapper) -> HTTP 200, 269,428 bytes of JSON
//   * native `fetch` (a fresh same-origin iframe: the "page only just navigated,
//     the signing hook is not installed yet" case) -> HTTP 200, body length 0
//     (identical with `cache: 'no-store'`, so it is the signature, not a cache miss)
// So "the page's fetch is still the native one" IS the empty-body condition, and it
// is determinable. It is also genuinely racy: `page.goto` resolving does not mean
// the SDK has patched fetch yet — probed 0 ms after a settle, the hook was still
// native in 2 of 3 runs, and whether the request wins that race was a coin flip.
// A fixed sleep is both slower and unreliable, so poll the signal itself, bounded.
const SIGN_READY_TIMEOUT_MS = 8000;
const SIGN_READY_POLL_MS = 100;
const SIGN_RETRY_DELAY_MS = 1000;

/**
 * Determinable "the next fetch will be signed" probe.
 *
 * A native `fetch` stringifies to `function () { [native code] }`; the SDK's
 * wrapper does not. `readyState` keeps us from firing at a document that is still
 * being replaced (the hook there belongs to the outgoing page).
 */
export function buildSignReadyEvaluate() {
    return `({
      readyState: String(document.readyState),
      hook: !/\\[native code\\]/.test(String(window.fetch)),
      fetchTag: String(window.fetch).slice(0, 80),
      acrawler: typeof window.byted_acrawler,
    })`;
}

/**
 * Poll until in-page fetch is signed, bounded by SIGN_READY_TIMEOUT_MS.
 *
 * Never throws and never turns a slow page into a hard failure: if the signal
 * never appears we return the last probe and let the caller's single retry decide.
 * An `evaluate` that fails mid-navigation is exactly what we are waiting out, so
 * it is swallowed and polled again.
 */
export async function waitForSignReady(page, timeoutMs = SIGN_READY_TIMEOUT_MS) {
    const startedAt = Date.now();
    let last = null;
    for (;;) {
        try {
            last = requireEvaluateObject(await page.evaluate(buildSignReadyEvaluate()), '签名就绪探测');
            if (last.hook === true && last.readyState === 'complete') {
                if (DEBUG_TIMING) {
                    console.error(`[douyin comments] 签名钩子就绪（等待 ${Date.now() - startedAt}ms）`);
                }
                return last;
            }
        } catch (error) {
            last = { error: String((error && error.message) || error) };
        }
        if (Date.now() - startedAt >= timeoutMs) {
            if (DEBUG_TIMING) {
                console.error(
                    `[douyin comments] 签名钩子未在 ${timeoutMs}ms 内就绪`
                    + `（fetch=${last?.fetchTag ?? last?.error ?? 'unknown'}），仍尝试一次`,
                );
            }
            return last;
        }
        await page.wait(SIGN_READY_POLL_MS / 1000);
    }
}

/**
 * "The server answered, but it did not sign the request" — the ONLY condition
 * worth re-issuing (the same argv works a moment later).
 *
 * Decided from the payload, not from the thrown error, because readPayload also
 * tags a fetch that THREW with COMMENT_SIGN_HINT: a transport abort is not a
 * signature answer, and retrying it would be exactly the "paper over the real bug"
 * the acceptance script forbids. So:
 *   * `ln === 0`                -> HTTP 200 + empty body = unsigned  -> retry
 *   * `ok === true`, `code !== 0` -> signed but rejected            -> retry
 *   * `total:0 + comments:[]`   -> valid JSON, never reaches here   -> 1 request
 *   * `err` / `bad` / HTTP !200 -> different problem                -> no retry
 */
export function isUnsignedPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    if (payload.err) return false;
    if (payload.bad) return false;
    if (payload.ln === 0) return true;
    return payload.ok === true && Number(payload.code) !== 0;
}

/** The upgraded error after BOTH attempts came back unsigned. */
export function buildSignRetryError(payload) {
    const status = Number(payload?.st) || 0;
    const what = payload?.ln === 0
        ? `连续 2 次拿到空 body（HTTP ${status}）`
        : `连续 2 次被服务端拒绝（status_code=${Number(payload?.code)}，${String(payload?.msg || 'no message')}）`;
    return new CommandExecutionError(
        `Douyin 评论列表${what}，签名未补齐；`
        + '确认浏览器停在已登录的 douyin.com 页面，或把窗口切到前台后重试',
        COMMENT_SIGN_HINT,
    );
}

/**
 * Fetch ONE comments page, re-issuing it AT MOST ONCE and only when the answer
 * was unsigned (see isUnsignedPayload).
 *
 * A valid `total:0 + comments:[]` is returned by the FIRST request, so a video
 * with no comments costs exactly one request. The retry re-uses the SAME cursor:
 * advancing past an unsigned window would silently skip those comments and still
 * report has_more=false. A second attempt that fails differently is surfaced as
 * itself — only "still unsigned" gets the upgraded error.
 */
export async function fetchCommentPage(page, awemeId, cursor) {
    const request = async () => requireEvaluateObject(
        await page.evaluate(buildCommentPageEvaluate(awemeId, cursor, COMMENT_PAGE_SIZE)),
        '评论列表',
    );

    const first = await request();
    if (!isUnsignedPayload(first)) return readPayload(first, '评论列表');

    console.error(
        `[douyin comments] 第 1 次请求拿到空 body（cursor=${cursor}，签名未补齐），`
        + `${SIGN_RETRY_DELAY_MS}ms 后重试一次`,
    );
    await sleep(SIGN_RETRY_DELAY_MS);
    // The hook may have landed while we waited; re-check it before re-issuing.
    await waitForSignReady(page);

    const second = await request();
    if (!isUnsignedPayload(second)) return readPayload(second, '评论列表');
    throw buildSignRetryError(second);
}

/** Split a user-supplied target into a bare id or a share short link. */
export function parseTarget(input) {
    const text = String(input ?? '').trim();
    if (!text) throw new ArgumentError('douyin comments 需要 <视频ID / 视频链接 / v.douyin.com 短链>');
    if (/^\d+$/.test(text)) return { id: text, shortUrl: '' };
    let url;
    try {
        url = new URL(text);
    } catch {
        throw new ArgumentError(`没法解析目标："${text}"（需要视频 ID、视频链接或 v.douyin.com 短链）`);
    }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !HOSTS.has(url.hostname)) {
        throw new ArgumentError('只接受 HTTPS 抖音链接（douyin.com / v.douyin.com）');
    }
    const fromPath = url.pathname.match(VIDEO_PATH)?.[1] ?? '';
    const modalId = url.searchParams.get('modal_id') ?? '';
    const id = fromPath || (/^\d+$/.test(modalId) ? modalId : '');
    if (id) return { id, shortUrl: '' };
    if (url.hostname === 'v.douyin.com') return { id: '', shortUrl: url.href };
    throw new ArgumentError(`链接里没有视频 ID："${text}"`);
}

/** Pull the aweme id out of a URL the browser actually landed on. */
export function idFromUrl(input) {
    try {
        const url = new URL(String(input ?? ''));
        if (!HOSTS.has(url.hostname)) return '';
        const pathId = url.pathname.match(VIDEO_PATH)?.[1] ?? '';
        if (pathId) return pathId;
        const modalId = url.searchParams.get('modal_id') ?? '';
        return /^\d+$/.test(modalId) ? modalId : '';
    } catch {
        return '';
    }
}

/**
 * `create_time` is Unix seconds. Asia/Shanghai is mandatory: an earlier adapter
 * hard-coded Tokyo and every timestamp came out one hour late.
 */
export function formatShanghaiTime(unixSeconds) {
    const n = Number(unixSeconds);
    if (!Number.isFinite(n) || n <= 0) return '';
    let parts;
    try {
        parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).formatToParts(new Date(n * 1000));
    } catch {
        return '';
    }
    const pick = (type) => parts.find((part) => part.type === type)?.value ?? '';
    const hour = pick('hour') === '24' ? '00' : pick('hour');
    return `${pick('year')}-${pick('month')}-${pick('day')} ${hour}:${pick('minute')}`;
}

/** `昵称: 正文 | 昵称: 正文`, capped at 200 chars. */
export function buildReplyPreview(subs) {
    const list = Array.isArray(subs) ? subs : [];
    const text = list
        .map((sub) => `${String(sub?.nick || '')}: ${String(sub?.txt || '')}`)
        .join(' | ');
    return text.slice(0, 200);
}

/**
 * Turn one evaluate payload into a JSON object, or throw the right typed error.
 *
 * Order matters: an empty body is the signature trap (not "no data"), and it must
 * not be reported as an empty comment list.
 */
export function readPayload(payload, label) {
    const value = requireEvaluateObject(payload, label);
    const status = Number(value.st) || 0;
    if (value.err) {
        throw new CommandExecutionError(`Douyin ${label} 请求失败：${value.err}`, COMMENT_SIGN_HINT);
    }
    if (value.ln === 0) {
        throw new CommandExecutionError(
            `Douyin ${label} 返回空 body（HTTP ${status}）：这是签名没补齐的典型表现，不是「没有数据」`,
            COMMENT_SIGN_HINT,
        );
    }
    if (value.bad) {
        throw new CommandExecutionError(
            `Douyin ${label} 返回的不是 JSON（HTTP ${status}，body 开头："${value.head}"）`,
        );
    }
    if (value.ok !== true) {
        throw new CommandExecutionError(
            `Douyin ${label} 请求失败：HTTP ${status}（body 开头："${value.head}"）`,
            COMMENT_SIGN_HINT,
        );
    }
    const code = Number(value.code);
    if (code !== 0) {
        const message = `Douyin ${label} 返回 status_code=${code}（${value.msg || 'no message'}）`;
        if (AUTH_LIKE.test(`${value.msg} ${value.head}`)) throw new AuthRequiredError('www.douyin.com', message);
        throw new CommandExecutionError(message, COMMENT_SIGN_HINT);
    }
    return value;
}

async function requireDouyinSession(page) {
    const cookies = await page.getCookies({ url: DOUYIN_WEB_ORIGIN });
    const names = new Set(cookies.map((cookie) => cookie.name));
    if (!SESSION_COOKIES.some((name) => names.has(name))) {
        throw new AuthRequiredError(
            'www.douyin.com',
            '抖音未登录：浏览器里没有 www.douyin.com 的会话 cookie',
        );
    }
}

async function currentUrlOf(page) {
    if (typeof page.getCurrentUrl !== 'function') return '';
    try {
        return String((await page.getCurrentUrl()) ?? '');
    } catch {
        return '';
    }
}

/** Land the shared tab on https://www.douyin.com/video/<id>. */
async function openVideoPage(page, id) {
    const target = buildDouyinVideoUrl(id);
    const current = await currentUrlOf(page);
    if (idFromUrl(current) === id) return;
    await page.goto(target, { settleMs: 2500 });
    if (idFromUrl(await currentUrlOf(page)) === id) return;
    // The detail page is a client-side route: give the SPA a moment to land on it.
    for (let attempt = 0; attempt < 3; attempt += 1) {
        await page.wait(0.5);
        if (idFromUrl(await currentUrlOf(page)) === id) return;
    }
}

/** Follow a v.douyin.com short link in the browser and read the landed id. */
async function resolveShortLink(page, shortUrl) {
    await page.goto(shortUrl, { settleMs: 2500 });
    let id = idFromUrl(await currentUrlOf(page));
    for (let attempt = 0; attempt < 4 && !id; attempt += 1) {
        await page.wait(0.5);
        id = idFromUrl(await currentUrlOf(page));
    }
    if (!id) {
        const landed = await currentUrlOf(page);
        throw new CommandExecutionError(
            `短链没能解析出视频 ID：${shortUrl}（当前页面 ${landed}）`,
            '确认短链没过期，并在浏览器里打开一次看它跳到哪个视频',
        );
    }
    return id;
}

function mapRow(row, index, withReplies) {
    return {
        index: index + 1,
        cid: String(row?.id || ''),
        user: String(row?.nick || ''),
        text: String(row?.txt || ''),
        likes: Number(row?.nLike) || 0,
        replies: Number(row?.nReply) || 0,
        time: formatShanghaiTime(row?.at),
        ip: String(row?.ipLbl || ''),
        pinned: Number(row?.stick) > 0,
        author_digged: row?.aDigged === true,
        ...(withReplies ? { reply_preview: buildReplyPreview(row?.subs) } : {}),
    };
}

cli({
    site: 'douyin',
    name: 'comments',
    access: 'read',
    description: '读取视频评论（一级评论 + 置顶/作者赞标记；--with-replies 附带平台内联的 1~3 条子回复预览），只读。'
        + '每行一条评论；末尾的 total / has_more 是整次读取的汇总列（每行重复）：total=该视频评论总数，'
        + 'has_more=true 表示还有没取到的评论（被 --limit / --all 上限截断，或某页被限流没拉到，此时列表不完整）',
    domain: 'www.douyin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    // Share the warm douyin tab: a cold navigate costs 15-20s of opencli's 60s kill.
    siteSession: 'persistent',
    example: 'opencli douyin comments 7717139893512926629 --limit 20 -f json',
    args: [
        { name: 'target', positional: true, required: true, help: '视频 ID、视频链接（douyin.com/video/<id>、/note/<id>）或 v.douyin.com 短链' },
        { name: 'limit', type: 'int', default: COMMENT_DEFAULT_LIMIT, help: '最多返回多少条一级评论（1~500，默认 50）' },
        { name: 'all', type: 'bool', default: false, help: '翻到 has_more=0 为止（仍受 500 条上限保护）' },
        { name: 'with-replies', type: 'bool', default: false, help: '额外输出 reply_preview（平台内联的子回复预览，最多 200 字）' },
    ],
    // Order matters: the summary columns stay last so the readable fields lead.
    columns: [
        'index', 'cid', 'user', 'text', 'likes', 'replies', 'time', 'ip', 'pinned', 'author_digged',
        'reply_preview', 'total', 'has_more',
    ],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        const deadline = startedAt + COMMENT_BUDGET_MS;
        const limit = normalizeLimit(kwargs.limit, COMMENT_DEFAULT_LIMIT, COMMENT_MAX_LIMIT, 'comments --limit');
        const wantAll = kwargs.all === true;
        const withReplies = kwargs['with-replies'] === true;
        const target = parseTarget(kwargs.target);

        await requireDouyinSession(page);

        let id = target.id;
        if (!id) id = await resolveShortLink(page, target.shortUrl);
        await openVideoPage(page, id);
        // `goto` resolving is NOT the same as "the signing hook is installed":
        // fire the first request before it lands and the server answers 200 + an
        // empty body. Wait for the determinable signal instead of a fixed sleep.
        await waitForSignReady(page);

        // One page, with the single retry an unsigned answer deserves (see
        // fetchCommentPage): a valid `total:0 + comments:[]` is a real result and
        // comes back from the FIRST request, never a second one.
        const fetchPage = (cursor) => fetchCommentPage(page, id, cursor);

        // Page 1 goes first: readable comments already prove the video exists, so
        // a flaky detail endpoint (it can answer HTTP 403 under load) must not be
        // able to fail a run that produced real rows.
        const firstPage = await fetchPage(0);
        const firstRows = Array.isArray(firstPage.rows) ? firstPage.rows : [];
        const firstEmpty = firstRows.length === 0 && Number(firstPage.tot) === 0;

        let detail = null;
        try {
            detail = readPayload(await page.evaluate(buildAwemeProbeEvaluate(id)), '视频详情');
        } catch (error) {
            if (error instanceof AuthRequiredError) throw error;
            detail = null;
        }
        const exists = detail ? detail.found === true : false;
        if (firstEmpty) {
            if (!detail) {
                throw new CommandExecutionError(
                    `抖音评论列表返回 0 条，但 detail 接口失败，无法确认视频 ${id} 是否存在——不能把「读失败」当成「0 条评论」`,
                    '稍后重试；若反复出现，检查浏览器里 www.douyin.com 是否被风控（403）',
                );
            }
            if (!exists) {
                throw new EmptyResultError(
                    'douyin comments',
                    `视频 ${id} 不存在、已删除或无权访问（detail 接口没有返回 aweme_detail）`,
                );
            }
        }
        // `desc` is no longer emitted: every key a row carries must be a declared
        // column (opencli's silent-column-drop check), and repeating the whole
        // video description on 200+ rows would be worse than dropping it.
        const detailCount = exists ? (Number(detail.cmtCnt) || 0) : 0;

        const maxCollect = wantAll ? COMMENT_MAX_LIMIT : limit;
        const seen = new Set();
        const collected = [];
        let cursor = 0;
        let pages = 0;
        let more = true;
        let listTotal = 0;
        let retries = 0;
        let truncated = false;
        let pagePayload = firstPage;

        while (pagePayload) {
            pages += 1;
            if (Number(pagePayload.tot) > 0) listTotal = Number(pagePayload.tot);
            const rows = Array.isArray(pagePayload.rows) ? pagePayload.rows : [];
            const before = collected.length;
            for (const row of rows) {
                // The server can return a whole page whose tail is beyond --limit:
                // that is still "more on the server", so it must reach has_more.
                if (collected.length >= maxCollect) {
                    truncated = true;
                    break;
                }
                const cid = String(row?.id || '');
                if (cid && seen.has(cid)) continue;
                if (cid) seen.add(cid);
                collected.push(row);
            }
            more = pagePayload.more === 1 || pagePayload.more === true;
            if (DEBUG_TIMING) {
                console.error(
                    `[douyin comments] page=${pages} cursor=${cursor} rows=${rows.length}`
                    + ` new=${collected.length - before} api_more=${more} total=${listTotal}`,
                );
            }
            // A page that comes back empty — or repeats a window already collected —
            // while the server still claims has_more is throttling, not "the end".
            // Retry the SAME cursor: advancing past it would silently skip that
            // window and still report has_more=false.
            if (collected.length >= maxCollect) break;
            if (collected.length === before) {
                if (rows.length === 0 && !more) break;
                // Nothing usable twice in a row: stop, but never claim the list is
                // complete — a window we could not fetch is still missing.
                if (retries >= 1) {
                    more = true;
                    break;
                }
                retries += 1;
                await sleep(COMMENT_PAGE_GAP_MS * 4);
                pagePayload = await fetchPage(cursor);
                continue;
            }
            retries = 0;
            if (!more) break;
            if (pages >= COMMENT_MAX_PAGES) break;
            // The budget never turns a valid request into an empty answer: page 1
            // always runs, and it is collected before this check can fire.
            if (Date.now() >= deadline) break;
            const nextCursor = Number(pagePayload.cur);
            cursor = Number.isFinite(nextCursor) && nextCursor > cursor ? nextCursor : cursor + COMMENT_PAGE_SIZE;
            await sleep(COMMENT_PAGE_GAP_MS);
            pagePayload = await fetchPage(cursor);
        }

        // opencli renders an ARRAY as N rows and a plain OBJECT as exactly one row,
        // so the old {total, fetched, has_more, aweme_id, video_desc, comments[]}
        // envelope collapsed into a single blank line under -f table / csv / md.
        // Emitting one object per comment is what makes the columns readable; the
        // run-level summary (total / has_more) rides along as repeated columns,
        // which is the only way to keep it without breaking the table renderer.
        //
        // A video with no comments therefore returns [] on purpose. That is still
        // distinguishable from a failed read: failures throw (EmptyResultError=66
        // for a missing video, CommandExecutionError=1 for signing/API errors), and
        // only a read that genuinely succeeded can reach this empty array.
        const total = listTotal > 0 ? listTotal : detailCount;
        const hasMore = more === true || truncated;
        return collected.map((row, index) => ({
            ...mapRow(row, index, withReplies),
            total,
            has_more: hasMore,
        }));
    },
});

export const __test__ = {
    buildAwemeProbeEvaluate,
    buildCommentPageEvaluate,
    buildReplyPreview,
    buildSignReadyEvaluate,
    buildSignRetryError,
    fetchCommentPage,
    formatShanghaiTime,
    idFromUrl,
    isUnsignedPayload,
    mapRow,
    parseTarget,
    readPayload,
    waitForSignReady,
};
