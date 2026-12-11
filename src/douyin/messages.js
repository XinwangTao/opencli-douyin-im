import { ArgumentError, AuthRequiredError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    buildClickConversationEvaluate,
    buildExtractMessagesEvaluate,
    buildResetMessagesScrollEvaluate,
    buildScrollMessagesEvaluate,
    CLICK_RENDER_WAIT_MS,
    COMMAND_BUDGET_MS,
    DEFAULT_MESSAGE_LIMIT,
    ensureChatPage,
    loadConversations,
    MAX_MESSAGE_LIMIT,
    MESSAGE_SCROLL_PASSES,
    MESSAGE_SCROLL_WAIT_MS,
    normalizeLimit,
    openConversation,
    requireEvaluateObject,
    resolveConversationRow,
} from './im.js';

/** Identity used to align two snapshots of the same virtual list. */
function rowKey(row) {
    return [
        row[0] ? String(row[0]) : '',
        row[1] ? String(row[1]) : '',
        row[2] ? String(row[2]) : '',
    ].join('\u001f');
}

/**
 * Merge one OLDER snapshot into the accumulated history.
 *
 * Scrolling up extends the top of the mounted window and drops rows off the
 * bottom, so `next` ends with the head of `previous`. The longest such overlap is
 * used to prepend only the genuinely new (older) rows, which keeps the original
 * time order and still preserves two identical messages that really are identical.
 * A plain "dedupe by text" would silently collapse those.
 */
export function mergeOlderMessages(previous, next) {
    const prevKeys = previous.map(rowKey);
    const nextKeys = next.map(rowKey);
    const maxOverlap = Math.min(prevKeys.length, nextKeys.length);
    let overlap = 0;
    for (let candidate = maxOverlap; candidate > 0; candidate -= 1) {
        let same = true;
        for (let i = 0; i < candidate; i += 1) {
            if (nextKeys[nextKeys.length - candidate + i] !== prevKeys[i]) {
                same = false;
                break;
            }
        }
        if (same) {
            overlap = candidate;
            break;
        }
    }
    if (overlap === 0) {
        // No shared window (the list re-rendered wholesale): keep everything that
        // was not already collected, oldest first.
        const known = new Set(prevKeys);
        return next.filter((row) => !known.has(rowKey(row))).concat(previous);
    }
    return next.slice(0, next.length - overlap).concat(previous);
}

cli({
    site: 'douyin',
    name: 'messages',
    access: 'read',
    description: '读取抖音某个会话的最近消息（关键词或 inbox 的 index），只读；1:1 私信会话的 sender 可能为空（平台 DOM 无发送者节点）',
    domain: 'www.douyin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    // One warm `site:douyin` tab shared by the four read-only IM commands: every
    // opencli invocation otherwise gets a brand-new tab, so `/chat` is loaded cold
    // (measured 15s~40s) before any work starts, which is what pushed this command
    // into opencli's 60s kill. `--site-session ephemeral` restores one-shot tabs.
    siteSession: 'persistent',
    args: [
        { name: 'target', positional: true, help: '会话关键词（子串匹配会话名）或 opencli douyin inbox 输出的 index' },
        { name: 'limit', type: 'int', default: DEFAULT_MESSAGE_LIMIT, help: '最多返回多少条消息（1~200）' },
    ],
    columns: ['index', 'sender', 'text', 'kind'],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        // One wall-clock budget for the whole command: opencli kills the process at
        // 60s, and a cold navigate alone takes 15-20s of it.
        const remainingMs = (reserve) => Math.max(0, startedAt + COMMAND_BUDGET_MS - Date.now() - (reserve || 0));
        const target = String(kwargs.target ?? '').replace(/\s+/g, ' ').trim();
        if (!target) {
            throw new ArgumentError('douyin messages requires a conversation keyword or an inbox index');
        }
        const limit = normalizeLimit(kwargs.limit, DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT, 'messages --limit');

        await ensureChatPage(page);
        const { conversations } = await loadConversations(page, remainingMs, 'douyin messages');
        // Name first: a conversation whose nickname is purely numeric (e.g. an
        // unresolved uid) must still be addressable by name. Only when nothing
        // matches by name does a numeric target fall back to the 1-based index.
        const resolved = resolveConversationRow(conversations, target, 'douyin messages');
        const name = resolved.name;
        const beforeSig = await openConversation(page, name, resolved.rowIndex, 'douyin messages');
        // The tab is shared between runs: clicking the conversation that is already
        // open does not remount the pane, so rewind it to the newest message first.
        await page.evaluate(buildResetMessagesScrollEvaluate());
        await page.wait(0.2);

        let state = requireEvaluateObject(
            await page.evaluate(buildExtractMessagesEvaluate(
                MAX_MESSAGE_LIMIT,
                Math.min(CLICK_RENDER_WAIT_MS, remainingMs(6000)),
                beforeSig,
            )),
            'messages',
        );
        if (state.requiresAuth) {
            throw new AuthRequiredError('www.douyin.com', 'Douyin messages requires a logged-in browser session');
        }
        if (!Array.isArray(state.items)) {
            throw new EmptyResultError('douyin messages', 'No message rows were found in this conversation');
        }

        // The pane keeps ~15 rows mounted. Scroll UP (older history) one viewport
        // at a time and prepend what was not mounted yet; stop as soon as the
        // scroller stops moving, so a short conversation never burns the budget.
        let collected = state.items.slice();
        let passes = 0;
        let stalled = 0;
        while (collected.length < limit && passes < MESSAGE_SCROLL_PASSES) {
            if (remainingMs(2500) <= 0) break;
            const scrolled = await page.evaluate(buildScrollMessagesEvaluate());
            if (!scrolled || scrolled.ok !== true) break;
            if (scrolled.after === scrolled.before) break;
            await page.wait(Math.max(0.15, Math.min(MESSAGE_SCROLL_WAIT_MS, remainingMs(2000)) / 1000));
            const next = requireEvaluateObject(
                await page.evaluate(buildExtractMessagesEvaluate(MAX_MESSAGE_LIMIT)),
                'messages',
            );
            if (!Array.isArray(next.items)) break;
            const merged = mergeOlderMessages(collected, next.items);
            passes += 1;
            if (merged.length <= collected.length) {
                stalled += 1;
                if (stalled >= 2) break;
            } else {
                stalled = 0;
            }
            collected = merged;
        }

        if (!collected.length) {
            const seenUrl = state.url ? String(state.url) : 'unknown-url';
            const seenText = state.bodyHead ? String(state.bodyHead) : 'no-text';
            throw new EmptyResultError(
                'douyin messages',
                `No messages were found in conversation "${name}" at ${seenUrl} (page text: "${seenText}").`,
            );
        }

        return collected.slice(-limit).map((row, index) => ({
            index: index + 1,
            sender: row[0] ? String(row[0]) : '',
            text: row[1] ? String(row[1]) : '',
            kind: row[2] ? String(row[2]) : 'text',
        }));
    },
});

export const __test__ = {
    buildClickConversationEvaluate,
    buildExtractMessagesEvaluate,
    buildResetMessagesScrollEvaluate,
    buildScrollMessagesEvaluate,
    mergeOlderMessages,
    normalizeLimit,
    resolveConversationRow,
};
