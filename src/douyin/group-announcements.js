import { ArgumentError, AuthRequiredError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    ANNOUNCEMENT_BUDGET_MS,
    buildOpenAnnouncementsFlowEvaluate,
    createStageTimer,
    DEFAULT_ANNOUNCEMENT_LIMIT,
    ensureChatPage,
    GROUP_FIRST_RENDER_WAIT_MS,
    GROUP_LIST_BUDGET_MS,
    listConversationNames,
    loadConversations,
    MAX_ANNOUNCEMENT_LIMIT,
    normalizeLimit,
    requireEvaluateObject,
    resolveConversationRow,
} from './im.js';

cli({
    site: 'douyin',
    name: 'group-announcements',
    access: 'read',
    description: '读取抖音群聊的公告（关键词或 inbox 的 index），只读；非群会话报参数错误',
    domain: 'www.douyin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    // Same reason as group-members: one warm `site:douyin` tab instead of a brand
    // new tab (and a 15s~40s cold `/chat` load) on every single run.
    siteSession: 'persistent',
    args: [
        { name: 'target', positional: true, help: '群关键词（子串匹配会话名）或 opencli douyin inbox 输出的 index' },
        { name: 'limit', type: 'int', default: DEFAULT_ANNOUNCEMENT_LIMIT, help: '最多返回多少条公告（1~200）' },
    ],
    // `truncated` exists because the announcement list is never scrolled any more:
    // if a group ever holds more cards than the panel renders, the flag says so
    // instead of returning the visible cards as if they were all of them.
    columns: ['index', 'publisher', 'time', 'text', 'truncated'],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        // 20s target (opencli kills the process at 60s). The whole cost is:
        // cold /chat navigate -> find the conversation -> open it -> ONE page
        // round-trip that waits for the pane, clicks 公告 and extracts.
        const mark = createStageTimer('group-announcements', startedAt);
        const remainingMs = (reserve) => Math.max(0, startedAt + ANNOUNCEMENT_BUDGET_MS - Date.now() - (reserve || 0));
        // Every opencli run gets a BRAND-NEW tab, so `/chat` is navigated cold each
        // time and that navigate alone has been measured at 7s ~ 40s. When it eats
        // the whole budget, another round-trip can only end in opencli's 60s kill,
        // so say why there is no data instead of dying with exit 75.
        const guardBudget = (stage) => {
            const elapsed = Date.now() - startedAt;
            if (remainingMs(0) > 0 && elapsed <= 30000) return;
            throw new EmptyResultError(
                'douyin group-announcements',
                `页面在时间预算内没准备好（${stage} 阶段已用 ${elapsed}ms / 预算 ${ANNOUNCEMENT_BUDGET_MS}ms），本次不出数据以免拖到 opencli 60s 强杀。`
                + '每次运行都是新标签、/chat 冷导航偶尔要 20~40s，重试通常更快。',
            );
        };
        const target = String(kwargs.target ?? '').replace(/\s+/g, ' ').trim();
        if (!target) {
            throw new ArgumentError('douyin group-announcements requires a group keyword or an inbox index');
        }
        const limit = normalizeLimit(
            kwargs.limit,
            DEFAULT_ANNOUNCEMENT_LIMIT,
            MAX_ANNOUNCEMENT_LIMIT,
            'group-announcements --limit',
        );
        // A purely numeric target is an inbox index, which only means something
        // against the full list: never stop the conversation scroll early for it.
        const indexMode = /^\d+$/.test(target);

        await ensureChatPage(page, { settleMs: remainingMs(0) > 6000 ? 300 : 150 });
        mark('ensureChatPage');
        guardBudget('ensureChatPage');

        const { conversations } = await loadConversations(page, remainingMs, 'douyin group-announcements', {
            budgetMs: GROUP_LIST_BUDGET_MS,
            reserveMs: 8000,
            maxPasses: 2,
            matchText: indexMode ? '' : target,
        });
        mark('loadConversations');
        guardBudget('loadConversations');

        const groupNames = listConversationNames(conversations, 'group');
        const groupHint = groupNames.length
            ? `可用群：${groupNames.join(', ')}`
            : '当前会话列表里没有群（列表可能被时间预算截断，先跑 opencli douyin inbox 看全量）';
        const notGroup = (seenTabs) => new ArgumentError(
            `该会话不是群聊（右侧没有 聊天/公告/收藏/设置 面板${seenTabs && seenTabs.length ? `，现有 tab：${seenTabs.join('/')}` : ''}）。${groupHint}`,
        );

        const resolved = resolveConversationRow(
            conversations,
            target,
            'douyin group-announcements',
            { availableNames: groupNames },
        );
        if (String(resolved.row && resolved.row[4] ? resolved.row[4] : '') === 'direct') {
            throw new ArgumentError(`"${resolved.name}" 是 1:1 私信会话，不是群聊。${groupHint}`);
        }

        // One round-trip does the rest: click the conversation, wait until the
        // right pane belongs to it, click 公告 and read the cards.
        const flowBudget = Math.min(9000, remainingMs(600));
        const state = requireEvaluateObject(
            await page.evaluate(buildOpenAnnouncementsFlowEvaluate(
                resolved.name,
                limit,
                Math.min(3000, Math.max(0, flowBudget - 2500)),
                Math.min(GROUP_FIRST_RENDER_WAIT_MS, Math.max(0, flowBudget)),
                Math.min(2500, Math.max(0, flowBudget)),
                flowBudget,
                resolved.rowIndex,
            )),
            'douyin group-announcements',
        );
        mark(`flow ok=${state.ok} rows=${(state.items || []).length} active=${state.activeMatched} attempts=${state.attempts} t=${JSON.stringify(state.timings || {})}`);

        if (state.ok !== true) {
            const seenText = state.bodyHead ? String(state.bodyHead) : 'no-text';
            const tabs = Array.isArray(state.tabs) ? state.tabs : [];
            if (state.reason === 'not-group') {
                if (state.requiresAuth) {
                    throw new AuthRequiredError('www.douyin.com', 'douyin group-announcements requires a logged-in browser session');
                }
                throw notGroup(tabs);
            }
            if (state.reason === 'conversation-not-found') {
                throw new EmptyResultError(
                    'douyin group-announcements',
                    `群 "${resolved.name}" 在这次打开的会话列表里没能点开（列表在读取和点击之间滚走了）。${groupHint}`,
                );
            }
            if (state.reason === 'tab-not-found') {
                throw new EmptyResultError(
                    'douyin group-announcements',
                    `群 "${resolved.name}" 打不开「公告」标签页（现有 tab：${tabs.join('/') || 'unknown'}；页面文字："${seenText}"）`,
                );
            }
            throw new EmptyResultError(
                'douyin group-announcements',
                `群 "${resolved.name}" 的公告面板没有渲染出来（${state.reason || 'unknown-reason'}；页面文字："${seenText}"）`,
            );
        }

        const items = Array.isArray(state.items) ? state.items : [];
        const truncated = state.truncated === true;
        if (!items.length) {
            throw new EmptyResultError(
                'douyin group-announcements',
                `群 "${resolved.name}" 没有公告（truncated=${truncated}；页面文字："${state.bodyHead || 'no-text'}"）`,
            );
        }

        mark(`done rows=${items.length} truncated=${truncated}`);
        return items.slice(0, limit).map((row, index) => ({
            index: index + 1,
            publisher: row[0] ? String(row[0]) : '',
            time: row[1] ? String(row[1]) : '',
            // Line breaks inside an announcement are collapsed to spaces (same
            // convention as messages); the text itself is never rewritten.
            text: row[2] ? String(row[2]) : '',
            truncated,
        }));
    },
});

export const __test__ = {
    buildOpenAnnouncementsFlowEvaluate,
    normalizeLimit,
};
