// comment-reply - reply to ONE comment under a Douyin video/note.
//
// Why this command is shaped the way it is (all measured, see im.js header):
//   * The reply box is a Draft.js contenteditable. document.execCommand('insertText')
//     can land the text TWICE on this build and then desync the component, so typing
//     goes through page.insertText() (CDP Input.insertText) only.
//   * The DOM carries no cid, so the caller's cid is first resolved to
//     (nickname, text) through the signed comments endpoint, then matched in the DOM.
//   * Nothing is ever clicked unless the box reads back EXACTLY the text we meant to
//     send: a duplicated box would post the wrong text.
//   * Without --confirm this is a dry-run: it opens the panel and matches the
//     comment, and never types and never clicks submit.
//   * After the submit click the outcome is only "seen a new reply" or "unknown".
//     "Unknown" is never reported as "failed" - that is how a duplicate happens.
import { AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    buildAwemeProbeEvaluate,
    buildCommentClearDraftEvaluate,
    buildCommentInsertFallbackEvaluate,
    buildCommentLocateScrollEvaluate,
    buildCommentMarkChipCloseEvaluate,
    buildCommentMarkSendEvaluate,
    buildCommentOpenPanelEvaluate,
    buildCommentReplyStateEvaluate,
    buildCommentReplyVerifyEvaluate,
    buildCommentTargetResolveEvaluate,
    COMMENT_EDITOR_WAIT_MS,
    COMMENT_MAX_TEXT,
    COMMENT_VERIFY_MS,
    COMMENT_VERIFY_POLL_MS,
    COMMENT_WAIT_MS,
    normalizeCid,
    normalizeCommentReplyText,
    normalizeCommentText,
    requireEvaluateObject,
    resolveAwemeId,
} from './im.js';

// opencli kills a browser command at 60s; the whole flow must settle before that.
const HARD_KILL_MS = 60000;
/** Everything up to and including the submit click must fit in this. */
const FLOW_BUDGET_MS = 34000;
const POLL_MS = 250;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** CSS/attr-driven 7-event click: only used when the runtime offers no CDP click. */
function buildSyntheticClickEvaluate(selector) {
    return `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: 'not-found' };
      const r = el.getBoundingClientRect();
      if (r.width <= 0) return { ok: false, reason: 'zero-size' };
      const init = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1,
        clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) };
      const types = ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
      for (const type of types) {
        el.dispatchEvent(type.indexOf('pointer') === 0 ? new PointerEvent(type, init) : new MouseEvent(type, init));
      }
      return { ok: true };
    })()`;
}

/**
 * Click a marked element. A trusted CDP click is preferred because this page
 * refuses to act on synthetic clicks on background windows; the synthetic path is
 * the fallback and its result is reported, never assumed.
 */
async function pressMarked(page, hasNative, rect, selector) {
    if (hasNative && rect && Number(rect.w) > 0) {
        await page.nativeClick(Math.round(rect.x + rect.w / 2), Math.round(rect.y + rect.h / 2));
        return { method: 'cdp', ok: true };
    }
    const res = await page.evaluate(buildSyntheticClickEvaluate(selector));
    const ok = !!(res && res.ok === true);
    return { method: 'synthetic', ok, reason: res && res.reason ? String(res.reason) : '' };
}

async function readState(page) {
    return requireEvaluateObject(await page.evaluate(buildCommentReplyStateEvaluate()), 'douyin comment-reply state');
}

/**
 * Poll until `done(state)` holds or the window closes. Returns the last state read,
 * so the caller can report the real reason instead of guessing.
 */
async function waitState(page, budgetMs, done) {
    const until = Date.now() + Math.max(0, budgetMs);
    let state = await readState(page);
    while (!done(state) && Date.now() < until) {
        await sleep(POLL_MS);
        state = await readState(page);
    }
    return state;
}

/** Clear the box and the reply chip so a failed attempt leaves no draft behind. */
async function cleanUp(page, hasNative, { clearText: clearTextToo }) {
    const out = { text_cleared: null, chip_cleared: null };
    let state = await readState(page);
    if (state.chip.found && hasNative) {
        // The chip's close control only reacts to trusted clicks (measured).
        const marked = await page.evaluate(buildCommentMarkChipCloseEvaluate());
        if (marked && marked.ok) {
            await page.nativeClick(Math.round(marked.rect.x + marked.rect.w / 2), Math.round(marked.rect.y + marked.rect.h / 2));
            const after = await waitState(page, 1200, (s) => !s.chip.found);
            out.chip_cleared = after.chip.found === false;
        }
    } else if (state.chip.found) {
        out.chip_cleared = false;
    }
    if (clearTextToo) {
        if (typeof page.pressKey === 'function') {
            try { await page.pressKey('Control+a'); await page.pressKey('Delete'); } catch { /* verified below */ }
        }
        let cleared = await page.evaluate(buildCommentClearDraftEvaluate());
        if (!(cleared && cleared.empty)) {
            cleared = await page.evaluate(buildCommentClearDraftEvaluate());
        }
        out.text_cleared = !!(cleared && cleared.empty === true);
    }
    return out;
}

cli({
    site: 'douyin',
    name: 'comment-reply',
    access: 'write',
    description: '回复抖音评论区里的某一条评论（默认 dry-run：只定位和校验，不输入、不点提交；加 --confirm true 才真发）',
    example: 'opencli douyin comment-reply 7000000000000000001 7000000000000000002 谢谢分享 --confirm true',
    domain: 'www.douyin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    siteSession: 'persistent',
    args: [
        { name: 'aweme', positional: true, required: true, help: '视频/图文 ID，或 douyin.com 的 /video/<id>、/note/<id> 链接' },
        { name: 'cid', positional: true, required: true, help: '目标评论的 cid（来自 comments 输出的 cid 列）' },
        { name: 'text', positional: true, required: true, help: `回复内容（1~${COMMENT_MAX_TEXT} 字，纯文本，不能跨行）` },
        { name: 'confirm', type: 'bool', default: false, help: '真正的发送开关；不带（或写成裸 --confirm）= dry-run，绝不输入、绝不点提交' },
    ],
    columns: [
        'dry_run',
        'sent',
        'status',
        'aweme_id',
        'cid',
        'matched_user',
        'matched_text',
        'is_reply_to_reply',
        'chars',
        'will_send',
        'reply_count',
        'elapsed_ms',
    ],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        // Validation happens before the browser is touched: a bad text must never
        // open a page, let alone type into a live comment box.
        const text = normalizeCommentReplyText(kwargs.text);
        const cid = normalizeCid(kwargs.cid);
        const awemeId = resolveAwemeId(kwargs.aweme);
        // Only `--confirm true` sends. A bare `--confirm` has no value and must stay
        // a dry-run - that trap already cost this repo one silent send.
        const confirm = kwargs.confirm === true;
        const want = normalizeCommentText(text);
        const chars = text.length;
        const hasNative = typeof page.nativeClick === 'function';
        const hasInsert = typeof page.insertText === 'function';
        const remainingMs = () => Math.max(0, startedAt + FLOW_BUDGET_MS - Date.now());
        const elapsedMs = () => Date.now() - startedAt;

        // ---- 1. land on the video page (also puts us on the signed API origin) --
        await page.goto(`https://www.douyin.com/video/${awemeId}`, { settleMs: 1800 });

        const aweme = requireEvaluateObject(await page.evaluate(buildAwemeProbeEvaluate(awemeId)), 'douyin comment-reply aweme');
        if (aweme.found !== true) {
            throw new EmptyResultError(
                'douyin comment-reply',
                `没能读到作品 ${awemeId}（detail 接口没有返回 aweme_id）。请确认 ID/链接正确、且当前浏览器已登录抖音；本次没有输入也没有发送。`,
            );
        }

        // ---- 2. cid -> (nickname, text) through the signed comments endpoint ----
        const resolved = requireEvaluateObject(
            await page.evaluate(buildCommentTargetResolveEvaluate(awemeId, cid, {
                maxPages: 10,
                timeoutMs: Math.max(6000, Math.min(15000, remainingMs() - 18000)),
            })),
            'douyin comment-reply cid',
        );
        if (resolved.ok !== true) {
            if (resolved.reason === 'signed-fetch-failed') {
                throw new AuthRequiredError(
                    'www.douyin.com',
                    'douyin comment-reply 的评论接口返回空 body（签名没补齐）：通常是会话已失效或页面不在 douyin.com 域内。请先在浏览器里登录抖音再重试；本次没有输入也没有发送。',
                );
            }
            throw new CommandExecutionError(
                `评论接口没能解析出 cid=${cid}（reason=${resolved.reason || 'na'}${resolved.code ? ` status=${resolved.code}` : ''}）。`
                + '本次没有输入也没有发送。确认已登录抖音、页面能刷出评论区后重试。',
            );
        }
        if (resolved.found !== true) {
            throw new EmptyResultError(
                'douyin comment-reply',
                `在作品 ${awemeId} 的评论接口里没找到 cid=${cid}（翻了 ${resolved.pages || 1} 页、${resolved.scanned || 0} 条一级评论，total=${resolved.total == null ? 'na' : resolved.total}）。`
                + '先用 comments 命令确认这条评论的 cid；子回复只有前 1~3 条会内联进接口，更深的子回复暂时读不到。本次没有输入也没有发送。',
            );
        }
        const targetNick = normalizeCommentText(resolved.nick);
        const targetText = normalizeCommentText(resolved.norm || resolved.text);

        // ---- 3. open the comment panel, match the comment in the DOM -----------
        let opened = requireEvaluateObject(await page.evaluate(buildCommentOpenPanelEvaluate()), 'douyin comment-reply panel');
        if (opened.ok !== true) {
            // 图文帖(/note)可能不是 /video 路由：换一条路由再试一次。
            await page.goto(`https://www.douyin.com/note/${awemeId}`, { settleMs: 1800 });
            opened = requireEvaluateObject(await page.evaluate(buildCommentOpenPanelEvaluate()), 'douyin comment-reply panel');
        }
        if (opened.ok !== true) {
            throw new EmptyResultError(
                'douyin comment-reply',
                `作品 ${awemeId} 的评论区打不开（点不开评论 tab，URL 或页面可能已不存在）。head="${String(opened.body_head || '').slice(0, 60)}"；本次没有输入也没有发送。`,
            );
        }

        const located = requireEvaluateObject(
            await page.evaluate(buildCommentLocateScrollEvaluate(
                targetNick,
                targetText,
                resolved.is_sub === true,
                { steps: 8, waitMs: 350 },
            )),
            'douyin comment-reply locate',
        );
        if (located.ok !== true) {
            // The list is virtualised: only the viewport's worth of comments is in
            // the DOM, so "not found" has to say whether we actually searched.
            const why = located.reason === 'comment-not-in-dom' || located.reason === 'no-comment-list'
                ? `在评论区滚了 ${located.scrolls || 0} 屏（当前挂载 ${located.mounted || located.items || 0} 条，`
                    + `${located.reached_end ? '已到底' : '还没到底'}）仍没找到「${targetNick}：${targetText}」。`
                    + '这条可能没被渲染出来（子回复需要先展开），或 cid 对应的正文与 DOM 不一致；先用 comments 复核 cid，或换一级评论的 cid。'
                : `目标评论找到了但回复按钮不在（reason=${located.reason || 'na'}）。`;
            throw new EmptyResultError('douyin comment-reply', `${why}本次没有输入也没有发送。`);
        }

        // Everything above is read-only, so the dry-run can answer honestly here.
        if (!confirm) {
            return {
                dry_run: true,
                aweme_id: awemeId,
                cid,
                matched_text: targetText,
                matched_user: targetNick,
                is_reply_to_reply: resolved.is_sub === true,
                chars,
                will_send: text,
                reply_count: located.reply_count,
                elapsed_ms: elapsedMs(),
            };
        }

        // ---- 4. open the reply target (chip) ----------------------------------
        const replyPress = await pressMarked(page, hasNative, located.rect, '[data-cr-reply-inner="1"]');
        let state = await waitState(page, COMMENT_WAIT_MS, (s) => s.chip.found);
        if (!state.chip.found && replyPress.method !== 'synthetic') {
            // A swallowed trusted click is common on a background window: retry once
            // synthetically before declaring failure.
            await page.evaluate(buildSyntheticClickEvaluate('[data-cr-reply-inner="1"]'));
            state = await waitState(page, COMMENT_WAIT_MS, (s) => s.chip.found);
        }
        if (!state.chip.found) {
            throw new CommandExecutionError(
                `点了「回复」但回复 chip 没出现（stage=chip，click=${replyPress.method}${replyPress.ok ? '' : `/${replyPress.reason}`}）。`
                + '本次没有输入也没有发送。加 --window foreground 重试一次。',
            );
        }

        // ---- 5. the Draft editor lazily mounts: click the fake placeholder -----
        if (!state.editor.found && state.placeholder) {
            await pressMarked(page, hasNative, state.placeholder, 'div._x9Gwl7G');
        }
        state = await waitState(page, COMMENT_EDITOR_WAIT_MS, (s) => s.editor.found);
        if (!state.editor.found) {
            throw new CommandExecutionError(
                `回复输入框没有挂载出来（stage=editor）。本次没有输入也没有发送；加 --window foreground 重试一次。`,
            );
        }

        // ---- 6. never type into a box that already holds someone's draft ------
        if (state.editor.empty !== true) {
            throw new CommandExecutionError(
                `回复输入框里已经有草稿（"${String(state.editor.norm || '').slice(0, 60)}"）。`
                + '为了避免把草稿和本条回复一起发出去，本次没有输入也没有发送；先在抖音里把草稿发掉或清掉再重跑。',
            );
        }

        // ---- 7. type: CDP insertText only (execCommand duplicates on Draft.js) -
        let inserted;
        if (hasInsert) {
            if (hasNative && state.editor.rect) {
                // insertText targets whatever holds focus; a trusted click parks the
                // caret inside the editor so the text cannot land elsewhere.
                await page.nativeClick(
                    Math.round(state.editor.rect.x + state.editor.rect.w / 2),
                    Math.round(state.editor.rect.y + state.editor.rect.h / 2),
                );
            }
            await page.insertText(text);
            inserted = { method: 'cdp-insertText' };
        } else {
            await page.evaluate(buildCommentInsertFallbackEvaluate(text));
            inserted = { method: 'execCommand-fallback' };
        }

        // ---- 8. the box must read back EXACTLY our text, or nothing is sent ---
        state = await waitState(page, 1500, (s) => s.editor.found && s.editor.norm === want);
        if (state.editor.norm !== want) {
            const got = String(state.editor.norm || '');
            const cleanup = await cleanUp(page, hasNative, { clearText: true });
            throw new CommandExecutionError(
                `文字没能原样进入回复输入框（期望 "${want}"，实际读到 "${got.slice(0, 100)}"，插入方式=${inserted.method}），`
                + `因此**没有点提交**。清空结果：输入框${cleanup.text_cleared ? '已清空' : '未确认已清空'}、chip ${cleanup.chip_cleared ? '已关掉' : '仍在'}。`
                + 'Draft.js 在合成插入下会重复落字，这类情况只能人工清一次再重试。',
            );
        }

        // ---- 9. the submit control must become usable ------------------------
        state = await waitState(page, COMMENT_WAIT_MS, (s) => s.button.found && s.button.usable === true);
        if (state.button.found !== true || state.button.usable !== true) {
            const b = state.button || {};
            const cleanup = await cleanUp(page, hasNative, { clearText: true });
            throw new CommandExecutionError(
                `提交键没有变成可用（display=${b.display || 'na'} rect=${b.w || 0}x${b.h || 0} cls=${b.cls || 'na'}），`
                + `因此**没有点提交**。清空结果：输入框${cleanup.text_cleared ? '已清空' : '未确认已清空'}、chip ${cleanup.chip_cleared ? '已关掉' : '仍在'}。`,
            );
        }

        // ---- 10. record the before-state, then click submit exactly once ------
        const beforeCount = Number(state.target.reply_count) || 0;
        const marked = requireEvaluateObject(await page.evaluate(buildCommentMarkSendEvaluate()), 'douyin comment-reply send');
        if (marked.usable !== true) {
            const cleanup = await cleanUp(page, hasNative, { clearText: true });
            throw new CommandExecutionError(
                `提交键在点击前又变成不可用了（display=${marked.display}），因此**没有点提交**。`
                + `清空结果：输入框${cleanup.text_cleared ? '已清空' : '未确认已清空'}、chip ${cleanup.chip_cleared ? '已关掉' : '仍在'}。`,
            );
        }
        const sendPress = await pressMarked(page, hasNative, marked.rect, '[data-cr-send-inner="1"]');

        // ---- 11. verify: a new reply under this comment carrying our text -----
        const verifyUntil = Date.now() + Math.min(COMMENT_VERIFY_MS, Math.max(2000, HARD_KILL_MS - 4000 - elapsedMs()));
        let seen = null;
        let last = null;
        while (Date.now() < verifyUntil) {
            last = requireEvaluateObject(
                await page.evaluate(buildCommentReplyVerifyEvaluate(text, beforeCount)),
                'douyin comment-reply verify',
            );
            if (last.ok === true && last.grew === true && last.matched === true) { seen = last; break; }
            if (last.rate_limited === true) { break; }
            if (last.ok !== true) { break; }
            await sleep(COMMENT_VERIFY_POLL_MS);
        }

        if (seen) {
            return {
                sent: true,
                status: 'verified',
                aweme_id: awemeId,
                cid,
                matched_user: targetNick,
                matched_text: targetText,
                is_reply_to_reply: resolved.is_sub === true,
                chars,
                reply_count: seen.count,
                elapsed_ms: elapsedMs(),
            };
        }

        if (last && last.rate_limited === true) {
            throw new CommandExecutionError(
                `点了提交，页面给出了频率限制提示，这条回复几乎肯定**没有发出去**。别连着重试，等几分钟再来；`
                + `先去评论区确认这条回复存不存在（点之前 replyContainer 是 ${beforeCount} 条，现在 ${last.count == null ? 'na' : last.count} 条）。`,
                'rate-limited：被抖音限流，本条大概率未发出。等待几分钟再试，不要连续重试。',
            );
        }

        // The click landed and we could not prove the result: that is UNKNOWN, not
        // "failed". Saying "retry" here is exactly how a duplicate reply happens.
        throw new CommandExecutionError(
            `点了提交（${sendPress.method}），但 ${COMMENT_VERIFY_MS / 1000}s 内没在目标评论的回复里看到这条（点之前 ${beforeCount} 条，现在 ${last && last.count != null ? last.count : 'na'} 条）。`
            + '**状态未知：这条回复可能已经发出去了。** 先去评论区核对这条回复是否存在，确认没有出现再重发，不要直接重试——重复点击就是重复回复。',
            'unknown-outcome：可能已发出。先在抖音评论区核对这条回复，再决定是否重发；不要直接重试。',
        );
    },
});

export const __test__ = {
    buildSyntheticClickEvaluate,
};
