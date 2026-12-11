// group-send - the first WRITE command in this repo.
//
// Safety shape, in the order it matters:
//   1. Without --confirm this is a dry-run: it opens the conversation and READS
//      the editor (exists / empty / button state / char count). It never types
//      and never clicks send, because typing alone leaves a draft behind.
//   2. With --confirm it sends exactly ONE message per call. There is no retry
//      loop: a retry is the caller's decision, made with the exit code in hand.
//   3. Failures are split into "nothing was sent" (exit 1, safe to retry),
//      "definitely failed" (Douyin's own retry marker) and "unknown" (the click
//      happened and no new row was seen). The unknown case must never be retried
//      blindly - it may already be delivered.
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    buildSendMessageFlowEvaluate,
    buildSendTargetProbeEvaluate,
    createStageTimer,
    ensureChatPage,
    GROUP_LIST_BUDGET_MS,
    loadConversations,
    MAX_INBOX_LIMIT,
    MIN_SEND_FLOW_BUDGET_MS,
    normalizeLimit,
    normalizeSendText,
    requireEvaluateObject,
    resolveConversationRow,
    SEND_BUDGET_MS,
} from './im.js';

// opencli kills the process at 60s; the whole command must settle before that.
const HARD_KILL_MS = 60000;
/** One page round-trip owns the send; this is what its internal waits add up to. */
const MAX_FLOW_BUDGET_MS = 22000;

cli({
    site: 'douyin',
    name: 'group-send',
    access: 'write',
    description: '往抖音群聊/私信发一条纯文本消息（默认 dry-run：只做只读检查，不输入、不点发送；加 --confirm 才真发）',
    example: 'opencli douyin group-send "Pcb挂件" "今晚 8 点开会" --confirm',
    domain: 'www.douyin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    siteSession: 'persistent',
    args: [
        { name: 'target', positional: true, required: true, help: '会话关键词（子串匹配会话名）或 opencli douyin inbox 输出的 index' },
        { name: 'text', positional: true, required: true, help: '要发送的纯文本（1~500 字符）' },
        { name: 'confirm', type: 'bool', default: false, help: '真正的发送开关；不带 = dry-run（绝不输入、绝不点按钮）' },
        { name: 'replace-draft', type: 'bool', default: false, help: '仅当输入框里的草稿与本次要发的文本（去空白/零宽后）完全相等时，清空这份残留草稿再发；不相等的草稿仍然拒绝，绝不覆盖' },
        { name: 'limit-guard', type: 'int', default: MAX_INBOX_LIMIT, help: `只读阶段最多扫多少个会话去找目标（1~${MAX_INBOX_LIMIT}），不影响发送本身` },
    ],
    // Union of the dry-run and the sent row, so neither shape drops a column.
    columns: [
        'dry_run',
        'sent',
        'group',
        'is_group',
        'editor_found',
        'button_found',
        'button_enabled',
        'editor_empty',
        'chars',
        'will_send',
        'message_id',
        // 1 = newest message row. Reported, never required: a delivered row at
        // position 2+ is still a delivered row (the group keeps talking above it).
        'matched_position',
        'text',
        'elapsed_ms',
    ],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        const mark = createStageTimer('group-send', startedAt);
        // One wall-clock ledger for the whole command (opencli kills at 60s).
        const remainingMs = (reserve) => Math.max(0, startedAt + SEND_BUDGET_MS - Date.now() - (reserve || 0));
        const elapsedMs = () => Date.now() - startedAt;
        const hardLeftMs = () => Math.max(0, HARD_KILL_MS - 1500 - elapsedMs());

        const target = String(kwargs.target ?? '').replace(/\s+/g, ' ').trim();
        if (!target) {
            throw new ArgumentError('douyin group-send requires a conversation keyword or an inbox index');
        }
        // Validation happens before the browser is touched: a bad text must never
        // open a chat, let alone type into it.
        const text = normalizeSendText(kwargs.text);
        const chars = text.length;
        const confirm = kwargs.confirm === true;
        // Only ever clears a draft that is byte-for-byte this same message; the
        // page-side check enforces that, this flag merely permits the attempt.
        const replaceDraft = kwargs['replace-draft'] === true;
        const limitGuard = normalizeLimit(kwargs['limit-guard'], MAX_INBOX_LIMIT, MAX_INBOX_LIMIT, 'group-send --limit-guard');
        const indexMode = /^\d+$/.test(target);

        const nav = await ensureChatPage(page, { settleMs: remainingMs(0) > 6000 ? 300 : 150 });
        mark(`ensureChatPage navigated=${Boolean(nav && nav.navigated)}`);

        const { conversations } = await loadConversations(page, remainingMs, 'douyin group-send', {
            budgetMs: GROUP_LIST_BUDGET_MS,
            // Leave the probe/send flow its own floor: the list is only the lookup.
            reserveMs: 12000,
            maxPasses: 2,
            matchText: indexMode ? '' : target,
            scanLimit: limitGuard,
        });
        mark('loadConversations');

        const resolved = resolveConversationRow(conversations, target, 'douyin group-send', {});
        const rowType = resolved.row && resolved.row[4] ? String(resolved.row[4]) : '';
        mark(`resolved index=${resolved.rowIndex} type=${rowType} name=${JSON.stringify(resolved.name)}`);

        // Why an editor is missing has three causes (selector / not mounted /
        // mounted at 0x0); these counters are what separates them, in the report.
        const diagNote = (payload) => {
            const d = payload && payload.diagnostics && typeof payload.diagnostics === 'object' ? payload.diagnostics : {};
            return `editor 命中 ${d.editor_sel_count}/${d.editor_visible_count} 个（选择器/可见），按钮命中 ${d.button_sel_count} 个，`
                + `视口 ${d.doc_size}，窗口有焦点=${d.has_focus}，在 iframe 内=${d.in_iframe}`;
        };

        if (!confirm) {
            // ---- dry-run: read-only, no typing, no click -----------------------
            const probeBudget = Math.min(8000, Math.max(2500, remainingMs(1500)));
            const probe = requireEvaluateObject(
                await page.evaluate(buildSendTargetProbeEvaluate(resolved.name, resolved.rowIndex, probeBudget)),
                'douyin group-send probe',
            );
            mark(`probe ok=${probe.ok} reason=${probe.reason || ''} active=${probe.activeMatched} editor=${probe.editor_found} button=${probe.button_found}/${probe.button_enabled} empty=${probe.editor_empty}`);
            if (probe.ok !== true) {
                if (probe.reason === 'conversation-not-found') {
                    throw new EmptyResultError(
                        'douyin group-send',
                        `抖音会话 "${resolved.name}" 在会话列表里没能点开（列表在读取和点击之间滚走了），本次没有输入也没有发送。直接重跑一次即可。`,
                    );
                }
                if (probe.requiresAuth === true || probe.reason === 'requires-auth') {
                    throw new AuthRequiredError('www.douyin.com', 'douyin group-send requires a logged-in browser session');
                }
                if (probe.reason === 'pane-not-switched') {
                    throw new CommandExecutionError(
                        `抖音会话 "${resolved.name}" 在列表里已经选中，但右侧消息面板没有切换过来`
                        + `（pane 签名没变，stage=${probe.stage || 'na'}；${diagNote(probe)}）。`
                        + '为避免把消息发到上一个会话，本次没有输入也没有发送。加 --window foreground 或手动点开该会话后重试。',
                    );
                }
                throw new CommandExecutionError(
                    `抖音会话 "${resolved.name}" 已点开，但没找到发送框（stage=${probe.stage || 'na'}；${diagNote(probe)}）。`
                    + '本次没有输入也没有发送；这不是 dry-run 能修的问题，先确认浏览器已登录抖音，再加 --window foreground 重试一次。',
                );
            }
            return {
                dry_run: true,
                group: resolved.name,
                is_group: rowType === 'group' ? true : (rowType === 'direct' ? false : probe.is_group_dom === true),
                editor_found: probe.editor_found === true,
                button_found: probe.button_found === true,
                button_enabled: probe.button_enabled === true,
                // false = the box already holds a draft; --confirm refuses to append to it.
                editor_empty: probe.editor_empty === true,
                chars,
                will_send: text,
                matched_position: '',
            };
        }

        // ---- --confirm: the one and only send ------------------------------
        const flowBudget = Math.min(MAX_FLOW_BUDGET_MS, remainingMs(600), hardLeftMs() - 1000);
        if (flowBudget < MIN_SEND_FLOW_BUDGET_MS) {
            throw new CommandExecutionError(
                `"${resolved.name}" 已经定位到，但这次的时间预算在会话列表阶段就用光了`
                + `（已用 ${elapsedMs()}ms / 目标 ${SEND_BUDGET_MS}ms），因此没有输入也没有发送。直接重跑通常 8~15s 就成功。`,
            );
        }
        mark(`sendFlow budget=${flowBudget}`);
        const state = requireEvaluateObject(
            await page.evaluate(buildSendMessageFlowEvaluate(resolved.name, text, resolved.rowIndex, flowBudget, {}, replaceDraft)),
            'douyin group-send',
        );
        mark(`sendFlow ok=${state.ok} reason=${state.reason || ''} status=${state.status || ''} clicks=${state.clicks} fresh=${state.fresh_rows} id=${state.message_id || ''} t=${state.elapsed_ms}`);

        if (state.ok !== true) {
            const stage = state.stage ? String(state.stage) : 'na';
            const reason = state.reason ? String(state.reason) : 'na';

            if (reason === 'conversation-not-found') {
                throw new EmptyResultError(
                    'douyin group-send',
                    `抖音会话 "${resolved.name}" 在会话列表里没能点开（列表在读取和点击之间滚走了），本次没有输入也没有发送。直接重跑一次即可。`,
                );
            }
            if (reason === 'requires-auth') {
                throw new AuthRequiredError('www.douyin.com', 'douyin group-send requires a logged-in browser session');
            }
            if (reason === 'conversation-not-active') {
                throw new CommandExecutionError(
                    `没能确认右侧面板已经切到 "${resolved.name}"（stage=${stage}）。为避免把消息发到别的会话，本次没有输入也没有发送。`
                    + '先手动点开这个会话、或加 --window foreground 后重试。',
                );
            }
            if (reason === 'pane-not-switched') {
                throw new CommandExecutionError(
                    `会话列表已选中 "${resolved.name}"，但右侧消息面板没有切换过来（stage=${stage}；${diagNote(state)}）。`
                    + '为避免把消息发到上一个会话，本次没有输入也没有发送。加 --window foreground 或手动点开该会话后重试。',
                );
            }
            if (reason === 'editor-missing' || reason === 'button-missing') {
                throw new CommandExecutionError(
                    `"${resolved.name}" 已打开，但找不到发送框或发送按钮（stage=${stage}；${diagNote(state)}）。`
                    + '本次没有输入也没有发送。先确认浏览器已登录抖音、页面停在 /chat，再加 --window foreground 重试一次。',
                );
            }
            if (reason === 'editor-has-draft') {
                throw new CommandExecutionError(
                    `"${resolved.name}" 的输入框里已经有草稿（"${state.draft_head ? String(state.draft_head) : ''}"）。`
                    + '为了避免把草稿和本次文本一起发出去，本次没有输入也没有发送；请先在抖音里把草稿处理掉再重跑。'
                    + (state.draft_matches_text === true
                        ? '看起来这份草稿就是本次要发的同一条文本（上次发送未点成的残留）：加 --replace-draft true 可以只清掉这一份再发。'
                        : '注意：这份草稿与本次文本不同，--replace-draft 也不会覆盖它。'),
                );
            }
            if (reason === 'draft-not-cleared') {
                throw new CommandExecutionError(
                    `"${resolved.name}" 的输入框里残留的是本次同一条文本，但清空后仍然读得到内容（"${state.draft_head ? String(state.draft_head) : ''}"），`
                    + '因此**没有输入也没有发送**。请手动在抖音里清空输入框后再重跑。',
                );
            }
            if (reason === 'duplicated-send') {
                throw new CommandExecutionError(
                    `本次发送出现了 ${state.duplicates ? String(state.duplicates) : '多'} 条文本相同的新消息（message_ids=${Array.isArray(state.message_ids) ? state.message_ids.join(',') : 'na'}）。`
                    + '**已经重复发出，立即停手**：不要重试、不要补发，先去群里确认哪几条是这次的，再人工处理多余的那几条。',
                    'duplicated：本次发出不止一条，先人工核对群里再决定怎么处理，禁止重发。',
                );
            }
            if (reason === 'editor-not-focused') {
                throw new CommandExecutionError(
                    `"${resolved.name}" 的发送框拿不到焦点（stage=focus），execCommand 无处可写，因此本次没有输入也没有发送。`
                    + '拖到后台的窗口会这样，加 --window foreground 重试。',
                );
            }
            if (reason === 'input-not-committed') {
                throw new CommandExecutionError(
                    `文字没能进入发送框（stage=insert，按钮没有变红），因此**没有发送**；`
                    + `已尝试清空输入框（清空${state.cleared === true ? '成功，框里现在是空的' : '未确认，请手动检查有没有留下草稿'}）。`
                    + `这通常是后台窗口导致焦点/选区丢失，加 --window foreground 重试。框内残留："${state.editor_head ? String(state.editor_head) : ''}"`,
                );
            }
            if (reason === 'send-failed') {
                throw new CommandExecutionError(
                    `消息已点击发送，但抖音给出了发送失败标记（retry，message_id=${state.message_id ? String(state.message_id) : 'na'}）。`
                    + '这是**确认失败**：这条没有送达。先看一眼群里的状态，再决定是否重发。',
                );
            }
            // Everything else reached the click: the outcome is UNKNOWN, never
            // "failed". Telling the caller to retry here is how a duplicate happens.
            // The editor tells two different stories and they must not be blurred:
            // an empty box means the page consumed the click (the message very
            // probably posted and only the row has not rendered), while a box that
            // still holds this text usually means the click never landed.
            const consumed = state.likely_sent === true;
            throw new CommandExecutionError(
                `点击了发送按钮，15s 内没在消息列表里看到这条新消息（stage=${stage} reason=${reason} clicks=${state.clicks} fresh_rows=${state.fresh_rows} retry=${state.retry}，已用 ${state.elapsed_ms}ms）。`
                + (consumed
                    ? '**状态未知：输入框已被消费，极可能已经发出去了。** 发送框在点击后被清空，说明这次点击被页面接收了，只是这条消息没在监控窗口内渲染出来。先在群里核对这条消息；确认没有出现再重发，不要直接重试。'
                    : '**状态未知：这条可能已经发出去了。** 发送框里还留着这次要发的文本，通常说明点击没有被接收，但也可能只是输入框回填。先去群里确认这条消息，不要盲目重试——重复点击就是重复发送；确认没有出现再重跑。'),
                consumed
                    ? 'likely-sent：输入框已被消费，极可能已发出。先在抖音里核对这条消息是否存在，再决定是否重发；不要直接重试。'
                    : 'unknown-outcome：可能已发出。先在抖音里核对这条消息是否存在，再决定是否重发。',
            );
        }

        mark(`sent id=${state.message_id} position=${state.matched_position} clicks=${state.clicks} cleared=${state.editor_cleared}`);
        return {
            sent: true,
            group: resolved.name,
            message_id: state.message_id ? String(state.message_id) : '',
            matched_position: Number.isFinite(state.matched_position) ? state.matched_position : '',
            text,
            chars,
            elapsed_ms: Date.now() - startedAt,
        };
    },
});

export const __test__ = {
    normalizeSendText,
    buildSendMessageFlowEvaluate,
    buildSendTargetProbeEvaluate,
};
