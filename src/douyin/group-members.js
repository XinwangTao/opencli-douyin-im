import { ArgumentError, AuthRequiredError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    buildCollectMembersFlowEvaluate,
    createStageTimer,
    DEFAULT_MEMBER_LIMIT,
    ensureChatPage,
    GROUP_FIRST_RENDER_WAIT_MS,
    GROUP_LIST_BUDGET_MS,
    listConversationNames,
    loadConversations,
    MAX_MEMBER_LIMIT,
    memberScrollPassesFor,
    MEMBER_BUDGET_MS,
    MEMBER_SCROLL_WAIT_MS,
    normalizeLimit,
    requireEvaluateObject,
    resolveConversationRow,
} from './im.js';

// opencli kills the process at 60s; every retry below has to fit inside that
// ceiling, so the flow never spends the last seconds it cannot get back.
const HARD_KILL_MS = 60000;
/** A flow that gets less than this cannot even click 设置 and wait for a pane. */
const MIN_FLOW_BUDGET_MS = 6000;
/** Task-level rule: only retry "the panel did not render" with a real budget left. */
const PANEL_RETRY_MIN_MS = 3000;
const PANEL_RETRY_MAX_MS = 10000;

cli({
    site: 'douyin',
    name: 'group-members',
    access: 'read',
    description: '读取抖音群聊的成员列表（关键词或 inbox 的 index），只读；total=群成员总数，truncated=true 表示没取全；群命令建议 --window background（foreground 会把窗口前置抢焦点，偶发成员面板不渲染）',
    example: 'opencli douyin group-members "示例群" --limit 5 -f table --window background',
    domain: 'www.douyin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    // Keep ONE warm `site:douyin` tab between runs. Every opencli invocation gets a
    // brand-new tab by default, so `/chat` is loaded from scratch every time and
    // that cold navigate alone has been measured at 15s~40s - more than the whole
    // 25s budget. With a warm tab the same command finishes in 3~8s. The flows below
    // are written for a reused tab (pane remount, scroll rewind, conversation reopen).
    siteSession: 'persistent',
    args: [
        { name: 'target', positional: true, help: '群关键词（子串匹配会话名）或 opencli douyin inbox 输出的 index' },
        { name: 'limit', type: 'int', default: DEFAULT_MEMBER_LIMIT, help: '最多返回多少个成员（1~500）' },
    ],
    // `total` is the authoritative 群成员(N) count parsed from the panel title
    // (0 = could not parse). `truncated` is true whenever the returned rows are
    // fewer than that count, so a 4-row answer can never look like a full list.
    // `user_id` is the React-fiber userId: it is what makes the dedupe exact, and
    // printing it lets the caller prove that rows are distinct people, not names.
    columns: ['index', 'name', 'role', 'user_id', 'total', 'truncated'],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        // One wall-clock ledger for the whole command, sized to the 25s target
        // (opencli kills the process at 60s). Every wait below is charged to it;
        // when it runs out the command degrades to the rows it already has.
        const mark = createStageTimer('group-members', startedAt);
        const remainingMs = (reserve) => Math.max(0, startedAt + MEMBER_BUDGET_MS - Date.now() - (reserve || 0));
        const elapsedMs = () => Date.now() - startedAt;
        // Opencli's own ceiling, minus a margin: a retry must land before 60s or it
        // only trades a clean exit 66 for a hard exit 75.
        const hardLeftMs = () => Math.max(0, HARD_KILL_MS - 1500 - elapsedMs());
        // Every opencli run gets a BRAND-NEW tab, so `/chat` is navigated cold each
        // time and that navigate alone has been measured at 7s ~ 40s. When it eats
        // the whole budget, another round-trip can only end in opencli's 60s kill,
        // so say why there is no data instead of dying with exit 75.
        const guardBudget = (stage) => {
            const elapsed = Date.now() - startedAt;
            if (remainingMs(0) > 0 && elapsed <= 30000) return;
            throw new EmptyResultError(
                'douyin group-members',
                `页面在时间预算内没准备好（${stage} 阶段已用 ${elapsed}ms / 预算 ${MEMBER_BUDGET_MS}ms），本次不出数据以免拖到 opencli 60s 强杀。`
                + '`/chat` 冷导航偶尔要 20~40s（复用暖标签时通常 3~8s），直接重试通常更快。',
            );
        };
        const target = String(kwargs.target ?? '').replace(/\s+/g, ' ').trim();
        if (!target) {
            throw new ArgumentError('douyin group-members requires a group keyword or an inbox index');
        }
        const limit = normalizeLimit(kwargs.limit, DEFAULT_MEMBER_LIMIT, MAX_MEMBER_LIMIT, 'group-members --limit');
        const indexMode = /^\d+$/.test(target);

        const nav = await ensureChatPage(page, { settleMs: remainingMs(0) > 6000 ? 300 : 150 });
        // Warm-tab state is the first question any failure here has to answer: the
        // reused `site:douyin` tab behaves differently from a cold one.
        const warmTabNote = () => (nav && nav.navigated
            ? '新建标签（本次冷导航了 /chat）'
            : `复用暖标签${nav && nav.url ? `（导航前 URL：${nav.url}）` : ''}`);
        mark(`ensureChatPage navigated=${Boolean(nav && nav.navigated)} from=${JSON.stringify((nav && nav.url) || '')}`);
        guardBudget('ensureChatPage');

        // The list phase may only use its own slice (GROUP_LIST_BUDGET_MS), so a
        // slow inbox can never eat the member panel's budget.
        const { conversations } = await loadConversations(page, remainingMs, 'douyin group-members', {
            budgetMs: GROUP_LIST_BUDGET_MS,
            reserveMs: 9000,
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
            'douyin group-members',
            { availableNames: groupNames },
        );
        if (String(resolved.row && resolved.row[4] ? resolved.row[4] : '') === 'direct') {
            throw new ArgumentError(`"${resolved.name}" 是 1:1 私信会话，不是群聊。${groupHint}`);
        }

        // One round-trip does the rest: click the conversation, wait until the right
        // pane belongs to it, open 设置 -> the member page and extract the list.
        const collect = (remount, budgetMs) => page.evaluate(buildCollectMembersFlowEvaluate(
            resolved.name,
            limit,
            memberScrollPassesFor(limit),
            MEMBER_SCROLL_WAIT_MS,
            budgetMs,
            Math.min(GROUP_FIRST_RENDER_WAIT_MS, Math.max(0, budgetMs)),
            Math.min(3000, Math.max(0, budgetMs - 3000)),
            remount,
            remount ? -1 : resolved.rowIndex,
        ));

        // One round-trip: wait for the right conversation, 设置 -> 成员 list, extract.
        // The flow gets a FLOOR, not just whatever the soft 25s target left over: a
        // 0ms budget makes every wait inside the flow return instantly, which used to
        // surface as "the member panel did not render" on a perfectly good group.
        const flowBudget = Math.max(
            Math.min(MIN_FLOW_BUDGET_MS, hardLeftMs() - 800),
            Math.min(14000, remainingMs(600)),
        );
        if (flowBudget < 1500) {
            throw new EmptyResultError(
                'douyin group-members',
                `群 "${resolved.name}" 已经定位到，但这次的时间预算在前面的会话列表阶段就用光了，成员面板还没点开（stage=flow-budget；已用 ${elapsedMs()}ms / 目标 ${MEMBER_BUDGET_MS}ms；暖标签：${warmTabNote()}）。`
                + '这不是群的问题，直接重跑通常 6~10s 就成功。',
            );
        }
        let state = requireEvaluateObject(await collect(false, flowBudget), 'douyin group-members');
        mark(`flow1 budget=${flowBudget} ok=${state.ok} rows=${(state.items || []).length} total=${state.total} attempts=${state.attempts} stage=${state.stage || ''} reason=${state.reason || ''} title=${JSON.stringify(state.title || '')} url=${JSON.stringify(state.url || '')} t=${JSON.stringify(state.timings || {})}`);

        const collected = (s) => (Array.isArray(s.items) ? s.items.length : 0);
        // total > 0 is authoritative; without it "still scrollable" is the only
        // honest signal. Either way it is computed from the state being returned.
        const isTruncated = (s) => {
            const total = Number(s.total) || 0;
            if (total > 0) return collected(s) < total;
            return s.atBottom !== true;
        };
        let truncated = isTruncated(state);

        // ---- "the panel did not render" is a timing symptom, not a verdict -------
        // The reported false negative: a legal group comes back as
        // `stage=overview member-overview-missing`, exit 66, right after a warm tab
        // was reused. Give it ONE bounded retry of the whole sequence (open the
        // conversation -> wait for the active pane -> click 设置 -> click the member
        // entry) before that becomes the answer, and bring the adapter tab back to
        // the front first: a backgrounded tab stalls the lazy pane mount.
        const renderFailure = (s) => Boolean(s) && s.ok !== true && (
            s.reason === 'member-overview-missing'
            || s.reason === 'member-pane-missing'
            || s.reason === 'panel-not-rendered'
        );
        // Only ever touch a single-tab session: selecting another command's tab would
        // steal its page (that is how the stray `OpenCLI Browser` tab bit us before).
        const activateTab = async () => {
            try {
                if (typeof page.tabs !== 'function' || typeof page.selectTab !== 'function') return false;
                const tabs = await page.tabs();
                if (tabs.length !== 1) return false;
                const only = tabs[0];
                if (!only || !only.page || only.active) return false;
                await page.selectTab(only.page);
                return true;
            } catch {
                return false;
            }
        };
        let panelRetry = 0;
        let panelRetryNote = '';
        if (renderFailure(state)) {
            const retryBudget = Math.min(PANEL_RETRY_MAX_MS, hardLeftMs() - 1000);
            const budgetOkay = remainingMs(0) >= PANEL_RETRY_MIN_MS || retryBudget >= MIN_FLOW_BUDGET_MS;
            if (budgetOkay && retryBudget >= 1500) {
                const activated = await activateTab();
                const again = requireEvaluateObject(await collect(false, retryBudget), 'douyin group-members');
                panelRetry = 1;
                panelRetryNote = `重试预算 ${retryBudget}ms、tab 前置=${activated ? '是' : '否'}、stage=${again.stage || '?'} ${again.reason || ''}`;
                mark(`panelRetry budget=${retryBudget} activated=${activated} ok=${again.ok} attempts=${again.attempts} stage=${again.stage || ''} reason=${again.reason || ''} url=${JSON.stringify(again.url || '')}`);
                if (again.ok === true) {
                    state = again;
                } else if (again.stage) {
                    // Keep the post-retry diagnosis: it is the fresher one.
                    state = again;
                }
                truncated = isTruncated(state);
            } else {
                panelRetryNote = `剩余预算不足（remaining=${remainingMs(0)}ms, hardLeft=${hardLeftMs()}ms），没有重试`;
            }
        }

        // A slow panel mounts 3-4 rows with no virtual spacer, which used to come
        // back as a "complete" 4-of-500 answer. Force a fresh mount once (聊天 ->
        // 设置 -> reopen) while there is still budget, then recompute truncated.
        // A remount only pays off when the panel clearly under-rendered: a handful
        // of rows, or less than half of what --limit asked for. Retrying a 48-of-50
        // answer costs another 10-20s and cannot add anything.
        const shortOfLimit = collected(state) < Math.min(limit, Math.max(10, Math.ceil(limit * 0.5)));
        const barelyAny = collected(state) < Math.min(10, limit);
        // A run that spent the whole scroll-pass budget is time-limited, not
        // under-rendered: the remount starts the same clock again from the top and
        // came back with fewer rows (measured: --limit 500 -> 100 rows in 12/12
        // passes, remount 51 rows, +8s for nothing). Skip it there.
        const passCap = memberScrollPassesFor(limit);
        const scrollBudgetSpent = Number(state.passesDone) >= passCap && collected(state) >= Math.min(10, limit);
        const shouldRetry = state.ok === true
            && !scrollBudgetSpent
            && (barelyAny || (truncated && shortOfLimit))
            && remainingMs(0) >= 2000;
        if (shouldRetry) {
            const retryBudget = Math.min(12000, remainingMs(400));
            const again = requireEvaluateObject(await collect(true, retryBudget), 'douyin group-members');
            mark(`flow2 ok=${again.ok} rows=${collected(again)} total=${again.total} title=${JSON.stringify(again.title || '')} t=${JSON.stringify(again.timings || {})}`);
            // Keep the better answer: a remount that returned nothing must not
            // replace rows that were already collected.
            if (again.ok === true && collected(again) >= collected(state)) {
                state = again;
            }
            truncated = isTruncated(state);
        }

        const seenText = state.bodyHead ? String(state.bodyHead) : 'no-text';
        const tabs = Array.isArray(state.tabs) ? state.tabs : [];
        const tabsInDom = Array.isArray(state.tabsInDom) ? state.tabsInDom : [];
        if (state.ok !== true) {
            if (state.reason === 'conversation-not-found') {
                throw new EmptyResultError(
                    'douyin group-members',
                    `群 "${resolved.name}" 在这次打开的会话列表里没能点开（列表在读取和点击之间滚走了）。${groupHint}`,
                );
            }
            if (state.reason === 'not-group') {
                if (state.requiresAuth) {
                    throw new AuthRequiredError('www.douyin.com', 'douyin group-members requires a logged-in browser session');
                }
                // Only a strip that is absent from the DOM at all reaches here; a
                // laid-out-at-0x0 strip is reported below as a render failure.
                throw notGroup(tabs);
            }
            const barNote = tabs.length
                ? `tab 条可见：${tabs.join('/')}`
                : (tabsInDom.length
                    ? `tab 条在 DOM 里但没有布局（${tabsInDom.join('/')}）`
                    : (state.barInDom ? 'tab 条在 DOM 里但不可见' : '没有看到 tab 条'));
            const retryNote = panelRetry
                ? `已重试 ${panelRetry} 次仍失败（${panelRetryNote}）`
                : `没有重试（${panelRetryNote || '剩余预算不足'}）`;
            throw new EmptyResultError(
                'douyin group-members',
                `群 "${resolved.name}" 是群聊，但右侧成员面板没渲染出来（stage=${state.stage || '?'} ${state.reason || 'unknown-reason'}；`
                + `${retryNote}；暖标签：${warmTabNote()}；${barNote}；页面文字："${seenText}"）。`
                + '这是渲染/时序问题，不是群的问题，直接重跑通常就成功；建议加 --window background（foreground 会把窗口前置抢焦点，懒加载更容易停住）。',
            );
        }
        const items = Array.isArray(state.items) ? state.items : [];
        const total = Number(state.total) || 0;
        if (!items.length) {
            throw new EmptyResultError(
                'douyin group-members',
                `群 "${resolved.name}" 的成员列表为空（标题 ${state.title || 'unknown'}；页面文字："${seenText}"）`,
            );
        }

        // Incomplete is a RESULT, not an error: return the rows that were really
        // collected and let truncated=true say the list is partial.
        const fiberStats = state.fiber && typeof state.fiber === 'object' ? state.fiber : null;
        if (fiberStats) mark(`fiber ${JSON.stringify(fiberStats)}`);
        mark(`done rows=${collected(state)} total=${total} truncated=${truncated}`);
        return items.slice(0, limit).map((row, index) => ({
            index: index + 1,
            name: row[0] ? String(row[0]) : '',
            // 群主 / 管理员 come from the row's own tag; 成员 from the section header.
            // Anything else stays empty - never guessed.
            role: row[1] ? String(row[1]) : '',
            // Empty when the fiber had no userId: never synthesized.
            user_id: row[2] ? String(row[2]) : '',
            total,
            truncated,
        }));
    },
});

export const __test__ = {
    buildCollectMembersFlowEvaluate,
    normalizeLimit,
};
