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
// Exact hosts accepted in a USER-SUPPLIED link (parseTarget / idFromUrl).
const HOSTS = new Set(['douyin.com', 'www.douyin.com', 'v.douyin.com', 'www.iesdouyin.com', 'iesdouyin.com']);

/**
 * "Is this hostname inside douyin.com?" — the page-domain guard's predicate.
 *
 * Deliberately suffix-based rather than the HOSTS set: the guard has to answer
 * for whatever the browser is standing on (www / m / v / a player subdomain),
 * while HOSTS only ever validates a URL the user typed.
 */
export function isDouyinHost(value) {
    const host = String(value || '').trim().toLowerCase().replace(/^\.+/, '');
    if (!host) return false;
    return host === 'douyin.com' || host.endsWith('.douyin.com')
        || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com');
}

// ── Page-domain guard ───────────────────────────────────────────────────────
// The bug this section exists for (measured 2026-12): with no warm `site:douyin`
// tab, the command ran on a fresh blank document, fetched the comment endpoint as
// an ABSOLUTE cross-origin URL from `about:blank`, and Chrome answered the
// TypeError "Failed to fetch" — which the old code reported as "签名未补齐".
//
// Two things make the old guard silently useless, so neither may be trusted here:
//   * `page.getCurrentUrl()` answers from the URL the last `page.goto()` was
//     ASKED for (opencli caches it as `_lastUrl`), so it says douyin.com while the
//     tab is still about:blank.
//   * `page.goto()` resolving does not mean the document arrived; cold navigation
//     to douyin.com measured 7–40s in this environment.
// Hence: probe `location`/`document` IN the page, and poll until the document is
// really there instead of sleeping a fixed amount.
const DOMAIN_READY_POLL_MS = 250;
/** Cold navigation to douyin.com measured 7–40s; wait at most this long for it. */
export const DOMAIN_NAV_BUDGET_MS = 30000;
/** opencli kills a browser command at 60s; keep head-room for rendering the rows. */
const COMMAND_SOFT_LIMIT_MS = 52000;
/** The guard may never starve page 1: always leave at least this much of the kill budget. */
const PAGE_MIN_MS = 8000;
const DOMAIN_HINT = '共享标签不在 douyin.com，相对/绝对 fetch 都发不出去：先 opencli browser open "https://www.douyin.com/" '
    + '--session "site:douyin" 把页面导航过去，或用 opencli douyin comments <id> --window foreground 重试';
const TRANSPORT_HINT = '这是传输/域问题，不是签名问题：确认共享标签停在 douyin.com'
    + '（opencli browser state --session "site:douyin"），或用 --window foreground 重试';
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

/**
 * Phase stopwatch for `OPENCLI_DY_DEBUG=1`.
 *
 * The command's fixed cost is paid BEFORE the first page and was invisible: the
 * per-page trace only started at `page=1`, so an early stop that took 19s showed
 * one row and told nobody where the time went. Every fixed-cost step now stamps
 * its own finish time and its own duration.
 */
function makeTimer(label = 'douyin comments') {
    const originAt = Date.now();
    let lastAt = originAt;
    return {
        /** Total since the command started (or since the last lap). */
        lap(name) {
            if (!DEBUG_TIMING) return;
            const now = Date.now();
            console.error(
                `[${label}] ⏱ ${name}: +${now - lastAt}ms (累计 ${now - originAt}ms)`,
            );
            lastAt = now;
        },
    };
}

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

/** "The next fetch will be signed" — the one fact both probes agree on. */
export function isSignReady(probe) {
    return !!probe && !probe.error && probe.hook === true && probe.readyState === 'complete';
}

/**
 * Poll until in-page fetch is signed, bounded by SIGN_READY_TIMEOUT_MS.
 *
 * Never throws and never turns a slow page into a hard failure: if the signal
 * never appears we return the last probe and let the caller's single retry decide.
 * An `evaluate` that fails mid-navigation is exactly what we are waiting out, so
 * it is swallowed and polled again.
 *
 * `known` is the probe the caller ALREADY took this command (the domain guard's
 * `readPageEnv`, which reports the same `hook`/`readyState`). Re-asking the page a
 * question we just answered is fixed cost with no new information — measured
 * 400–900ms per invocation before this fast path.
 */
export async function waitForSignReady(page, timeoutMs = SIGN_READY_TIMEOUT_MS, known = null) {
    if (isSignReady(known)) {
        if (DEBUG_TIMING) console.error('[douyin comments] 签名钩子已就绪（沿用域守卫的探测，0ms）');
        return { readyState: known.readyState, hook: true };
    }
    const startedAt = Date.now();
    let last = null;
    let attempts = 0;
    for (;;) {
        attempts += 1;
        try {
            last = requireEvaluateObject(await page.evaluate(buildSignReadyEvaluate()), '签名就绪探测');
            if (isSignReady(last)) {
                if (DEBUG_TIMING) {
                    console.error(
                        `[douyin comments] 签名钩子就绪（等待 ${Date.now() - startedAt}ms）`,
                    );
                }
                return last;
            }
        } catch (error) {
            last = { error: String((error && error.message) || error) };
        }
        if (DEBUG_TIMING) {
            console.error(
                `[douyin comments] 签名探测 #${attempts} 未就绪（${Date.now() - startedAt}ms，`
                + `readyState=${last?.readyState ?? '?'} hook=${last?.hook ?? '?'}`
                + `${last?.error ? ` error=${last.error}` : ''}）`,
            );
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

// ── Live page probe (authoritative; see the guard note above) ───────────────

/**
 * Read the page's real location/readiness FROM inside the document.
 *
 * `readyState` and the body length are what tell "a douyin document has actually
 * loaded" apart from "the tab still shows about:blank after a goto was issued".
 */
export function buildPageEnvEvaluate() {
    return `({
      href: String(location.href),
      host: String(location.hostname),
      readyState: String(document.readyState),
      bodyText: document.body ? String(document.body.innerText || '').length : 0,
      bodyChildren: document.body ? document.body.children.length : 0,
      hook: !/\\[native code\\]/.test(String(window.fetch)),
    })`;
}

/** Never throws: an `evaluate` that fails mid-navigation is just "not ready yet". */
export async function readPageEnv(page) {
    const blank = {
        href: '', host: '', readyState: '', bodyText: 0, bodyChildren: 0, hook: false, error: '',
    };
    try {
        const raw = await page.evaluate(buildPageEnvEvaluate());
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { ...blank, error: '页面探测没有返回对象' };
        }
        return {
            href: String(raw.href || ''),
            host: String(raw.host || '').trim().toLowerCase(),
            readyState: String(raw.readyState || ''),
            bodyText: Number(raw.bodyText) || 0,
            bodyChildren: Number(raw.bodyChildren) || 0,
            hook: raw.hook === true,
            error: '',
        };
    } catch (error) {
        return { ...blank, error: String((error && error.message) || error) };
    }
}

/** "A douyin document is really loaded here" — the only state worth fetching from. */
export function isPageReady(env) {
    if (!env || env.error) return false;
    if (!isDouyinHost(env.host)) return false;
    if (env.readyState !== 'complete') return false;
    return env.bodyText > 0 || env.bodyChildren > 0;
}

/** One-line "where was the page when it failed" for an error message. */
export function describePageEnv(env) {
    if (!env) return '';
    const host = env.host || 'unknown';
    const state = env.readyState || 'unknown';
    if (env.error) return `页面探测失败（${env.error}），上一次域 ${host}，readyState ${state}`;
    return `页面域 ${host}，readyState ${state}`;
}

/**
 * Land the shared tab on douyin.com and PROVE it with an in-page probe.
 *
 * Returns `{ navigated, target, env }`. When the tab still is not on a loaded
 * douyin document after a bounded navigation attempt, throws the DOMAIN error —
 * never the "signature" one: a request that never left the browser was not a
 * signing failure, and saying so sends the next debugger down the wrong path.
 */
export async function ensureDouyinDomain(page, awemeId, options = {}) {
    const startedAt = Date.now();
    const budgetMs = Number.isFinite(options.budgetMs) && options.budgetMs > 0
        ? options.budgetMs
        : DOMAIN_NAV_BUDGET_MS;
    const hardEnd = Number.isFinite(options.deadline) ? options.deadline : startedAt + budgetMs;
    const navEnd = Math.min(startedAt + budgetMs, hardEnd);
    const settleMs = Number.isFinite(options.settleMs) ? Math.max(0, options.settleMs) : 1200;

    const before = await readPageEnv(page);
    if (isPageReady(before)) {
        if (DEBUG_TIMING) {
            console.error(
                `[douyin comments] 域守卫通过：已在 ${before.href}`
                + `（readyState=${before.readyState}，签名钩子=${before.hook ? 'ready' : 'pending'}），不导航`
                + `（耗时 ${Date.now() - startedAt}ms）`,
            );
        }
        return { navigated: false, target: '', env: before };
    }

    // The video page is the best landing spot (it also warms the SPA the command
    // needs next); the home page is the fallback for a bare id / short link.
    const targets = [];
    if (/^\d+$/.test(String(awemeId || ''))) targets.push(buildDouyinVideoUrl(String(awemeId)));
    targets.push(`${DOUYIN_WEB_ORIGIN}/`);

    let env = before;
    let navigated = false;
    const navErrors = [];
    for (const target of targets) {
        if (Date.now() >= navEnd) break;
        if (DEBUG_TIMING) {
            console.error(
                `[douyin comments] 域守卫：当前 "${env.href || 'unknown'}"`
                + `（${describePageEnv(env)}），导航到 ${target}`,
            );
        }
        try {
            await page.goto(target, { settleMs });
            navigated = true;
        } catch (error) {
            navErrors.push(String((error && error.message) || error));
        }
        // `goto` resolving is not "the document arrived": poll the live document.
        for (;;) {
            env = await readPageEnv(page);
            if (isPageReady(env)) {
                if (DEBUG_TIMING) {
                    console.error(
                        `[douyin comments] 域守卫完成：${env.href}`
                        + `（耗时 ${Date.now() - startedAt}ms，navigated=${navigated}）`,
                    );
                }
                return { navigated, target, env };
            }
            if (Date.now() >= navEnd) break;
            await page.wait(DOMAIN_READY_POLL_MS / 1000);
        }
    }
    const where = env.href || env.host || before.href || 'unknown';
    const tried = navigated ? '，已尝试导航但仍不对' : '，也没能导航过去';
    const detail = env.error ? `；${describePageEnv(env)}` : `（${describePageEnv(env)}，body ${env.bodyText} 字）`;
    const navNote = navErrors.length ? `；导航错误：${navErrors[0]}` : '';
    throw new CommandExecutionError(
        `页面不在 douyin.com 域（当前 ${where}）${tried}${detail}${navNote}`,
        DOMAIN_HINT,
    );
}

/**
 * Fetch ONE comments page, re-issuing it AT MOST ONCE for the SAME reason it
 * failed, and never for a different one (see isUnsignedPayload):
 *
 *   * transport throw (`Failed to fetch` = page not on douyin.com, or the network
 *     layer) -> re-arm the DOMAIN once, then re-issue. Re-issuing on the same
 *     broken page cannot work, and calling it "unsigned" is a lie.
 *   * HTTP 200 + empty body / rejected-but-signed -> signature retry (below).
 *   * `total:0 + comments:[]` -> valid result from the FIRST request, one request.
 *
 * The retry re-uses the SAME cursor: advancing past an unsigned window would
 * silently skip those comments and still report has_more=false.
 */
export async function fetchCommentPage(page, awemeId, cursor, hooks = {}) {
    const request = async () => requireEvaluateObject(
        await page.evaluate(buildCommentPageEvaluate(awemeId, cursor, COMMENT_PAGE_SIZE)),
        '评论列表',
    );

    // A transport throw is not an answer. Give the domain guard one chance to fix
    // the page, then re-issue; if it is still a throw, report it AS a transport
    // failure with the page state, never as "签名未补齐".
    const reArmDomain = async (payload) => {
        if (typeof hooks.ensureDomain !== 'function') return payload;
        console.error(
            `[douyin comments] 请求传输失败（${String(payload.err)}，cursor=${cursor}）：`
            + '先确认/修复页面域，再重试一次',
        );
        await hooks.ensureDomain();
        return request();
    };

    let first = await request();
    if (first.err) first = await reArmDomain(first);
    if (!isUnsignedPayload(first)) return readPayload(first, '评论列表', await pageEnvFor(first, page));

    console.error(
        `[douyin comments] 第 1 次请求拿到空 body（cursor=${cursor}，签名未补齐），`
        + `${SIGN_RETRY_DELAY_MS}ms 后重试一次`,
    );
    await sleep(SIGN_RETRY_DELAY_MS);
    // The hook may have landed while we waited; re-check it before re-issuing.
    await waitForSignReady(page);

    let second = await request();
    if (second.err) second = await reArmDomain(second);
    if (!isUnsignedPayload(second)) return readPayload(second, '评论列表', await pageEnvFor(second, page));
    throw buildSignRetryError(second);
}

/** Page state to hang on a transport error; `null` when the payload was an answer. */
async function pageEnvFor(payload, page) {
    if (!payload || !payload.err) return null;
    return readPageEnv(page);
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
 * Three different faults used to share one message ("签名未补齐"), which is the
 * part that made this bug un-debuggable. They are now told apart:
 *   1. `err`  — the fetch threw (no page in douyin.com, or the network/CORS
 *               layer). Never a signature problem; carries the page domain and
 *               readyState so the next step is obvious.
 *   2. `ln===0` — HTTP 200 with an empty body. THIS is the signature trap, and
 *               the only case the sign-retry path is allowed to act on.
 *   3. HTTP !200 / bad JSON — the request reached the server and it answered.
 *
 * Order matters: an empty body must not be reported as an empty comment list.
 */
export function readPayload(payload, label, env = null) {
    const value = requireEvaluateObject(payload, label);
    const status = Number(value.st) || 0;
    if (value.err) throw buildTransportError(value, label, env);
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

/** The transport-level failure: original throw + the page state it happened on. */
export function buildTransportError(value, label, env = null) {
    const where = describePageEnv(env);
    const detail = where ? `；${where}` : '';
    return new CommandExecutionError(
        `Douyin ${label} 请求失败：${String(value?.err ?? 'unknown')}${detail}`,
        TRANSPORT_HINT,
    );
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

/** Live URL of the page. NOT `page.getCurrentUrl()`: that one replays the last requested URL. */
async function currentUrlOf(page) {
    const env = await readPageEnv(page);
    return env.href || '';
}

/**
 * REMOVED: `openVideoPage(page, id)`.
 *
 * It navigated the shared tab to `https://www.douyin.com/video/<id>` before every
 * read whenever the tab stood on a DIFFERENT video, then polled up to 4s for the
 * SPA route to land. Measured cost of that navigation on this machine (2026-12,
 * warm logged-in tab): **6774ms / 7151ms** per invocation — i.e. 70% of a 9–10s
 * early-stop read, for a page load the endpoint never needed. It was pure fixed
 * cost, not paging cost: the comment/detail endpoints only require a loaded,
 * logged-in document on the douyin.com origin (they are same-origin signed
 * fetches, and the guard below is what proves the document is really there).
 *
 * Note the guard still lands on the video page when it MUST navigate (a blank or
 * foreign tab): that is the cold path, where one navigation is unavoidable and
 * the video page is the best landing spot. The difference is that a tab which is
 * already on a loaded douyin document is now left where it is.
 */

/** Follow a v.douyin.com short link in the browser and read the landed id. */
async function resolveShortLink(page, shortUrl) {
    await page.goto(shortUrl, { settleMs: 1200 });
    const deadline = Date.now() + DOMAIN_NAV_BUDGET_MS;
    let id = idFromUrl(await currentUrlOf(page));
    for (let attempt = 0; attempt < 20 && !id && Date.now() < deadline; attempt += 1) {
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
        + '每行一条评论；末尾的 total / has_more / stopped_at_known / scanned 是整次读取的汇总列（每行重复）：'
        + 'total=该视频评论总数，has_more=true 表示还有没取到的评论（被 --limit / --all 上限截断，或某页被限流没拉到，此时列表不完整）；'
        + 'stopped_at_known=true 表示用了 --stop-at-cid 且翻到了那条已知评论（此时列表是「比它新的」增量，has_more 恒为 false，'
        + 'scanned=本次实际扫过的条数，含命中的那条）;'
        + 'stopped_at_known=false 表示没命中早停 cid（或没给该参数），按 --limit / --all / has_more 正常结束',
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
        { name: 'stop-at-cid', type: 'string', default: '', help: '早停：翻页时遇到该 cid 立即停止（不返回它，也不返回更早的评论）；与 --all 互斥' },
        { name: 'with-replies', type: 'bool', default: false, help: '额外输出 reply_preview（平台内联的子回复预览，最多 200 字）' },
    ],
    // Order matters: the summary columns stay last so the readable fields lead.
    // `stopped_at_known` / `scanned` MUST stay here: opencli's convention audit
    // (`adapter check`) fails a command whose rows emit keys absent from `columns`
    // (rule silent-column-drop), and `-f table` would silently drop them.
    columns: [
        'index', 'cid', 'user', 'text', 'likes', 'replies', 'time', 'ip', 'pinned', 'author_digged',
        'reply_preview', 'total', 'has_more', 'stopped_at_known', 'scanned',
    ],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        // Two ledgers, because a cold tab can eat the whole run:
        //   * `deadline`     — the paging ledger (unchanged), gating pages >= 2.
        //   * `softDeadline` — opencli kills the command at 60s; the domain guard
        //                      must reserve PAGE_MIN_MS of it so page 1 always runs.
        // A slow cold navigation therefore costs pages, never the first result.
        const deadline = startedAt + COMMENT_BUDGET_MS;
        const softDeadline = startedAt + COMMAND_SOFT_LIMIT_MS;
        const domainDeadline = Math.min(startedAt + DOMAIN_NAV_BUDGET_MS, softDeadline - PAGE_MIN_MS);
        const limit = normalizeLimit(kwargs.limit, COMMENT_DEFAULT_LIMIT, COMMENT_MAX_LIMIT, 'comments --limit');
        const wantAll = kwargs.all === true;
        const stopAtCid = String(kwargs['stop-at-cid'] ?? '').trim();
        // Mutually exclusive on purpose: --stop-at-cid means "stop at the first
        // already-seen comment" (an incremental read), --all means "page until the
        // server runs out" (a full read). Honouring both would silently do one of
        // the two, so the conflict is a usage error, decided before any browser work.
        if (stopAtCid && wantAll) {
            throw new ArgumentError(
                'douyin comments --stop-at-cid 与 --all 互斥：--stop-at-cid 是「翻到这条已知 cid 就停」（增量读），'
                + '--all 是「翻到底」（全量读）。要早停就去掉 --all；要全量就去掉 --stop-at-cid',
            );
        }
        const withReplies = kwargs['with-replies'] === true;
        const target = parseTarget(kwargs.target);
        const timer = makeTimer();
        timer.lap('参数解析完成');

        await requireDouyinSession(page);
        timer.lap('会话 cookie 校验');

        let id = target.id;
        if (!id) id = await resolveShortLink(page, target.shortUrl);
        // THE fix: prove the tab is on a loaded douyin.com document BEFORE the
        // first fetch. On about:blank the absolute endpoint URL is cross-origin
        // and Chrome throws "Failed to fetch" — the exact bug this guards.
        //
        // The returned `env` is the authoritative in-page probe of the document we
        // are about to fetch from, so it is ALSO the answer to "is the signing hook
        // installed?" — one probe, not two. When the guard had to navigate, its
        // env is the post-navigation document, which is exactly the one we want.
        const domain = await ensureDouyinDomain(page, id, { deadline: domainDeadline });
        timer.lap('域守卫');
        // No video-page navigation here on purpose: see the note where
        // `openVideoPage` used to live (measured 6.8–7.2s of pure fixed cost).
        // `domain.env` is the probe of the document we will fetch from, so the
        // sign-ready check costs nothing when the hook is already installed and
        // still polls (bounded) when it is not.
        await waitForSignReady(page, SIGN_READY_TIMEOUT_MS, domain.env);
        timer.lap('签名就绪');

        // One page, with the single retry each failure class deserves (see
        // fetchCommentPage): a valid `total:0 + comments:[]` is a real result and
        // comes back from the FIRST request, never a second one. A transport throw
        // re-arms the domain first — it is never folded into the sign retry.
        const reArmDomain = () => ensureDouyinDomain(page, id, {
            deadline: Math.min(softDeadline - PAGE_MIN_MS, Date.now() + DOMAIN_NAV_BUDGET_MS),
        });
        const fetchPage = (cursor) => fetchCommentPage(page, id, cursor, { ensureDomain: reArmDomain });

        // Page 1 goes first: readable comments already prove the video exists, so
        // a flaky detail endpoint (it can answer HTTP 403 under load) must not be
        // able to fail a run that produced real rows.
        const firstPage = await fetchPage(0);
        timer.lap('第 1 页评论');
        const firstRows = Array.isArray(firstPage.rows) ? firstPage.rows : [];
        const firstEmpty = firstRows.length === 0 && Number(firstPage.tot) === 0;

        // LAZY on purpose: the detail probe used to run on EVERY read (measured
        // 586–884ms and one extra signed request) while its only two consumers are
        // "an empty list might not mean empty" and "no page reported a total".
        // A normal read with rows answers both from the comment payload itself.
        const probeDetail = async () => {
            try {
                return readPayload(await page.evaluate(buildAwemeProbeEvaluate(id)), '视频详情');
            } catch (error) {
                if (error instanceof AuthRequiredError) throw error;
                return null;
            }
        };
        if (firstEmpty) {
            const detail = await probeDetail();
            timer.lap('视频详情探测（空列表时确认视频存在）');
            if (!detail) {
                throw new CommandExecutionError(
                    `抖音评论列表返回 0 条，但 detail 接口失败，无法确认视频 ${id} 是否存在——不能把「读失败」当成「0 条评论」`,
                    '稍后重试；若反复出现，检查浏览器里 www.douyin.com 是否被风控（403）',
                );
            }
            if (detail.found !== true) {
                throw new EmptyResultError(
                    'douyin comments',
                    `视频 ${id} 不存在、已删除或无权访问（detail 接口没有返回 aweme_detail）`,
                );
            }
        }
        // `desc` is no longer emitted: every key a row carries must be a declared
        // column (opencli's silent-column-drop check), and repeating the whole
        // video description on 200+ rows would be worse than dropping it.

        const maxCollect = wantAll ? COMMENT_MAX_LIMIT : limit;
        const seen = new Set();
        const collected = [];
        let cursor = 0;
        let pages = 0;
        let more = true;
        let listTotal = 0;
        let retries = 0;
        let truncated = false;
        // Early-stop ledger, reported per row (opencli renders a plain object as ONE
        // row, so run-level data only survives as repeated columns).
        //   stoppedAtKnown — the --stop-at-cid boundary was reached.
        //   scanned        — comments this run actually looked at, the boundary included.
        let stoppedAtKnown = false;
        let scanned = 0;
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
                // Comments are time-descending, so the first known cid proves every
                // later row is older than what the caller already saw. Stop here and
                // return neither the boundary nor anything after it — this is what
                // turns "monitor a video" from a full read into one page.
                scanned += 1;
                if (stopAtCid && cid === stopAtCid) {
                    stoppedAtKnown = true;
                    break;
                }
                if (cid && seen.has(cid)) continue;
                if (cid) seen.add(cid);
                collected.push(row);
            }
            more = pagePayload.more === 1 || pagePayload.more === true;
            if (DEBUG_TIMING) {
                console.error(
                    `[douyin comments] page=${pages} cursor=${cursor} rows=${rows.length}`
                    + ` new=${collected.length - before} api_more=${more} total=${listTotal}`
                    + `${stoppedAtKnown ? ` stop_at_known=${stopAtCid}` : ''}`,
                );
            }
            if (stoppedAtKnown) break;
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
        // `total` prefers what the comment endpoint itself reported. The detail
        // probe is only consulted for the corner case where no page carried a
        // `tot` at all — it must not be requested on the normal path (see above).
        let total = listTotal;
        if (total <= 0 && collected.length > 0) {
            const detail = await probeDetail();
            timer.lap('视频详情探测（无 total 时兜底）');
            if (detail && detail.found === true) total = Number(detail.cmtCnt) || 0;
        }
        // An early stop is not a truncation: the caller asked for "everything newer
        // than this cid" and got exactly that, so has_more (documented as "the list
        // is incomplete because of a cap or a throttle") stays false. `stopped_at_known`
        // and `scanned` are what say where the read stopped and how far it went.
        const hasMore = stoppedAtKnown ? false : (more === true || truncated);
        return collected.map((row, index) => ({
            ...mapRow(row, index, withReplies),
            total,
            has_more: hasMore,
            stopped_at_known: stoppedAtKnown,
            scanned,
        }));
    },
});

export const __test__ = {
    buildAwemeProbeEvaluate,
    buildCommentPageEvaluate,
    buildPageEnvEvaluate,
    buildReplyPreview,
    buildSignReadyEvaluate,
    buildSignRetryError,
    buildTransportError,
    describePageEnv,
    ensureDouyinDomain,
    fetchCommentPage,
    formatShanghaiTime,
    idFromUrl,
    isDouyinHost,
    isPageReady,
    isSignReady,
    isUnsignedPayload,
    mapRow,
    parseTarget,
    readPageEnv,
    readPayload,
    waitForSignReady,
};
