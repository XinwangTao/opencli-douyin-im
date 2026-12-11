import { AuthRequiredError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    buildChatUrl,
    buildExtractInboxEvaluate,
    COMMAND_BUDGET_MS,
    DEFAULT_INBOX_LIMIT,
    INBOX_LIST_BUDGET_MS,
    MAX_INBOX_LIMIT,
    normalizeLimit,
    requireEvaluateObject,
    splitInboxBudget,
} from './im.js';

cli({
    site: 'douyin',
    name: 'inbox',
    access: 'read',
    description: '列出抖音会话（私信 + 群），只读（列表是虚拟滚动，自动翻到底合并去重）',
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
        { name: 'limit', type: 'int', default: DEFAULT_INBOX_LIMIT, help: '最多返回多少个会话（1~100）' },
        { name: 'unread', type: 'bool', default: false, help: '只返回 unread>0 的会话（在已采集行上过滤；一个都没有时报 66 而不是空数组）' },
    ],
    columns: ['index', 'name', 'last_message', 'time', 'unread', 'type', 'truncated'],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        // Everything below shares one wall-clock budget measured from the start of
        // the command: a cold /chat navigate can take 15-20s of opencli's 60s cap,
        // so no phase may sleep for a fixed amount of time.
        const remainingMs = (reserve) => Math.max(0, startedAt + COMMAND_BUDGET_MS - Date.now() - (reserve || 0));
        const limit = normalizeLimit(kwargs.limit, DEFAULT_INBOX_LIMIT, MAX_INBOX_LIMIT, 'inbox --limit');
        const unreadOnly = kwargs.unread === true;
        // With --unread the filter runs AFTER collection, so collecting only
        // `limit` rows could starve the filter (a page of fully-read conversations
        // would look like "no unread at all"). Collect the widest allowed window
        // instead; the scroll loop is deadline-bounded, so this costs no extra time.
        const extractLimit = unreadOnly ? MAX_INBOX_LIMIT : limit;

        let currentUrl = '';
        if (page.getCurrentUrl) {
            try {
                currentUrl = (await page.getCurrentUrl()) || '';
            } catch {
                currentUrl = '';
            }
        }
        if (!/https:\/\/www\.douyin\.com\/chat\b/.test(currentUrl)) {
            await page.goto(buildChatUrl(), { settleMs: 300 });
        }
        await page.wait(0.3);

        const { paint, scroll, hard } = splitInboxBudget(Math.min(INBOX_LIST_BUDGET_MS, remainingMs(2000)));
        const readInbox = async (paintMs, scrollMs, hardMs) => requireEvaluateObject(
            await page.evaluate(buildExtractInboxEvaluate(extractLimit, paintMs, scrollMs, hardMs)),
            'inbox',
        );
        let payload = await readInbox(paint, scroll, hard);
        // The chat shell can be up while the virtual list is still mounting, and a
        // slow paint must never be reported as an empty inbox: retry once with
        // whatever budget is left before giving up.
        if (!payload.requiresAuth && (!Array.isArray(payload.items) || !payload.items.length) && remainingMs(3000) > 1200) {
            await page.wait(1.2);
            payload = await readInbox(600, 1200, Math.min(6000, remainingMs(1500)));
        }
        if (payload.requiresAuth) {
            throw new AuthRequiredError('www.douyin.com', 'Douyin inbox requires a logged-in browser session');
        }
        if (!Array.isArray(payload.items) || !payload.items.length) {
            const seenUrl = payload.url ? String(payload.url) : 'unknown-url';
            const seenText = payload.bodyHead ? String(payload.bodyHead) : 'no-text';
            throw new EmptyResultError(
                'douyin inbox',
                `No Douyin inbox conversations were found at ${seenUrl} (page text: "${seenText}"). `
                + 'Open https://www.douyin.com/chat in a logged-in browser first.',
            );
        }

        const truncated = payload.truncated === true;
        const collected = payload.items;
        // `--unread` filters the rows that were actually collected. Returning an
        // empty array here would be indistinguishable from "the inbox is empty", so
        // a filter that hides everything must surface as 66 with the numbers.
        const rows = unreadOnly ? collected.filter((row) => Number(row[3]) > 0) : collected;
        if (unreadOnly && !rows.length) {
            const where = truncated
                ? '列表是虚拟滚动，预算内没翻到底，未读会话可能还在尚未加载的部分；可以加大 --limit 或稍后重试。'
                : '列表已翻到底，所以确实没有未读会话。';
            throw new EmptyResultError(
                'douyin inbox --unread',
                `当前只采集到 ${collected.length} 个会话（truncated=${truncated}），其中 unread>0 的有 0 个。${where}`,
            );
        }
        return rows.slice(0, limit).map((row, index) => ({
            index: index + 1,
            name: row[0] ? String(row[0]) : '',
            last_message: row[1] ? String(row[1]) : '',
            time: row[2] ? String(row[2]) : '',
            unread: Number(row[3]) || 0,
            type: row[4] ? String(row[4]) : 'unknown',
            // true = the list still had more to scroll when the time budget ran
            // out, so this is only the conversations that were visible.
            truncated,
        }));
    },
});

export const __test__ = {
    buildChatUrl,
    buildExtractInboxEvaluate,
    normalizeLimit,
    splitInboxBudget,
};
