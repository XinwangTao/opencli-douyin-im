// Shared helpers for the read-only Douyin IM adapters (inbox / messages).
//
// Hard rule for this file: nothing here may send, submit, delete or mutate.
// The only accepted side effect is that opening a conversation marks it read.
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

export const DEFAULT_INBOX_LIMIT = 20;
export const MAX_INBOX_LIMIT = 100;
export const DEFAULT_MESSAGE_LIMIT = 20;
export const MAX_MESSAGE_LIMIT = 200;

export const CHAT_URL = 'https://www.douyin.com/chat';

export const CONVERSATION_SELECTOR = 'div[class*="conversationConversationItemwrapper"]';
export const CONVERSATION_LIST_SELECTOR = 'div[class*="conversationConversationListwrapper"]';
export const MESSAGE_ROW_SELECTOR = 'div[class*="messageMessageBoxselectableRow"]';
export const MESSAGE_LIST_SELECTOR = 'div[class*="messageMessageListlist"]';

/**
 * Time budgets, all measured from the start of the command function.
 * opencli kills a browser command at 60s and a cold `/chat` navigate alone can
 * eat 15-20s of that, so neither the first paint nor the scroll passes may use a
 * fixed sleep: every wait is bounded by the remaining share of COMMAND_BUDGET_MS.
 */
export const COMMAND_BUDGET_MS = 25000;
/**
 * Per-command caps for the two group commands. They are the targets the harness
 * measures against (browser idle): a run that crosses them is wasted work, and a
 * run that reaches opencli's 60s kill is a hard failure (exit 75). Both ledgers
 * start at the first line of the command function, so the cold `/chat` navigate
 * is inside them.
 */
export const ANNOUNCEMENT_BUDGET_MS = 20000;
export const MEMBER_BUDGET_MS = 25000;
/**
 * Conversation-list share for the group commands. They only need to FIND one
 * conversation, so they must not pay for the full inbox scroll: `matchText`
 * stops the scroll as soon as the target row is mounted (usually pass 0).
 */
export const GROUP_LIST_BUDGET_MS = 4500;
export const FIRST_PAINT_WAIT_MS = 2500;
export const CLICK_RENDER_WAIT_MS = 2000;
export const INBOX_LIST_BUDGET_MS = 10000;
export const INBOX_SCROLL_PASSES = 3;
export const INBOX_SCROLL_WAIT_MS = 700;
export const MESSAGE_SCROLL_PASSES = 5;
export const MESSAGE_SCROLL_WAIT_MS = 650;

/** fn: messageSignature() -> "<count>|<first row text>|<last row text>" (browser side). */
const SIGNATURE_SNIPPET = `const messageSignature = () => {
        const rows = Array.from(document.querySelectorAll('${MESSAGE_ROW_SELECTOR}'));
        const flat = (el) => String(el ? el.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 40);
        return rows.length + '|' + flat(rows[0]) + '|' + flat(rows[rows.length - 1]);
      };`;

/**
 * fn: scrollableAncestor(start, minOverflow) -> nearest scroll container (browser side).
 * Both virtual lists are nested several layout-only divs deep, so the container is
 * discovered from a live row instead of being hard-coded to one class name.
 */
const SCROLL_HELPER_SNIPPET = `const scrollableAncestor = (start, minOverflow) => {
        const floor = typeof minOverflow === 'number' ? minOverflow : 4;
        let node = start;
        while (node && node !== document.body) {
          const style = window.getComputedStyle(node);
          const scrolls = /(auto|scroll|overlay)/.test(style.overflowY);
          if (scrolls && node.scrollHeight > node.clientHeight + floor) return node;
          node = node.parentElement;
        }
        return null;
      };`;

/**
 * Split a wall-clock budget between the first-paint poll, the conversation list
 * scroll passes, and the "list did not mount at all" hard wait.
 *
 * `paint` only bounds the nickname-resolve poll (the SPA first renders raw uid
 * titles); `hard` bounds the case where the chat shell is up but no row exists
 * yet, which must NOT be treated as an empty inbox — giving up there is what
 * turned a slow paint into a bogus exit 66.
 */
export function splitInboxBudget(budgetMs) {
    const total = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 0;
    const paint = Math.max(0, Math.min(FIRST_PAINT_WAIT_MS, Math.floor(total * 0.35)));
    const scroll = Math.max(0, Math.min(INBOX_SCROLL_PASSES * (INBOX_SCROLL_WAIT_MS + 200), total - paint));
    return { paint, scroll, hard: total };
}

/**
 * Validate a limit instead of silently clamping it (convention: no Math.min).
 * Throws ArgumentError so agents see a usage error rather than a truncated result.
 */
export function normalizeLimit(value, defaultValue = DEFAULT_INBOX_LIMIT, maxValue = MAX_INBOX_LIMIT, label = 'limit') {
    const raw = String(value ?? '').trim();
    if (!raw) return defaultValue;
    if (!/^\d+$/.test(raw)) {
        throw new ArgumentError(`douyin ${label} must be an integer between 1 and ${maxValue}`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 1 || n > maxValue) {
        throw new ArgumentError(`douyin ${label} must be an integer between 1 and ${maxValue}`);
    }
    return n;
}

export function requireEvaluateObject(payload, label) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new CommandExecutionError(`Douyin ${label} returned malformed browser payload`);
    }
    return payload;
}

export function requireActionOk(payload, label) {
    const result = requireEvaluateObject(payload, label);
    if (result.ok !== true) {
        throw new CommandExecutionError(`Douyin ${label} failed: ${result.reason || 'unknown-reason'}`);
    }
    return result;
}

/**
 * Per-stage wall-clock marks, printed to stderr only when OPENCLI_DY_DEBUG=1.
 *
 * The budget problems in these adapters are not visible from the total runtime
 * alone (a cold `/chat` navigate and a stuck virtual list cost the same seconds),
 * so every phase closes with mark('<phase>'). Off by default: `-f json` output and
 * the normal stderr must stay clean for scripts.
 */
const DEBUG_TIMING = (() => {
    try {
        return process.env.OPENCLI_DY_DEBUG === '1';
    } catch {
        return false;
    }
})();

export function createStageTimer(commandLabel, startedAt) {
    const label = `[douyin ${commandLabel}]`;
    const base = Number.isFinite(startedAt) ? startedAt : Date.now();
    const mark = (stage) => {
        const elapsed = Date.now() - base;
        if (DEBUG_TIMING) console.error(`${label} stage=${String(stage)} at=${elapsed}ms`);
        return elapsed;
    };
    mark.elapsed = () => Date.now() - base;
    return mark;
}

/** Strip an unread badge such as `（2）` / `(12)` from a conversation name. */
export function cleanConversationName(raw) {
    return String(raw ?? '').replace(/[（(]\s*\d+\s*[）)]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Names of the collected conversations, optionally restricted to one `type`
 * ('group' / 'direct' / 'unknown'). Used to list what the user *could* have asked
 * for in an empty-result hint, so a typo never reads as "there is nothing here".
 */
export function listConversationNames(conversations, type) {
    const wanted = type ? String(type) : '';
    return (Array.isArray(conversations) ? conversations : [])
        .filter((row) => !wanted || String(row[4] || '') === wanted)
        .map((row) => (row[0] ? String(row[0]) : ''))
        .filter(Boolean);
}

/**
 * Resolve a `<target>` (conversation-name substring, or a 1-based inbox index)
 * against a collected conversation list.
 *
 * Shared by messages / group-announcements / group-members so the "name first,
 * index only as a fallback" rule exists in exactly one place: a conversation whose
 * nickname is purely numeric must still be addressable by name, and a bad index is
 * a usage error (exit 2) rather than an empty result (66).
 *
 * `conversations` are the positional inbox rows `[name, last_message, time, unread, type]`.
 * Returns `{ rowIndex (0-based), name, row }`.
 */
export function resolveConversationRow(conversations, target, commandLabel, options = {}) {
    const label = String(commandLabel || 'douyin').trim();
    const rows = Array.isArray(conversations) ? conversations : [];
    const names = rows.map((row) => (row[0] ? String(row[0]) : ''));
    const rawTarget = String(target ?? '').replace(/\s+/g, ' ').trim();
    const needle = cleanConversationName(rawTarget).toLowerCase();
    if (!needle) {
        throw new ArgumentError(`${label} requires a conversation keyword or an inbox index`);
    }
    const available = (options.availableNames || listConversationNames(rows, options.availableType)).join(', ');
    const haystack = names.map((name) => cleanConversationName(name).toLowerCase());

    let rowIndex = haystack.indexOf(needle);
    if (rowIndex < 0) {
        rowIndex = haystack.findIndex((name) => name && name.includes(needle));
    }
    if (rowIndex < 0) {
        if (!/^\d+$/.test(rawTarget)) {
            throw new EmptyResultError(
                label,
                `no conversation matched "${rawTarget}". Available conversations: ${available || 'none'}`,
            );
        }
        const wanted = Number(rawTarget);
        if (!Number.isSafeInteger(wanted) || wanted < 1 || wanted > names.length) {
            throw new ArgumentError(
                `${label} index ${rawTarget} is out of range 1~${names.length}. Available conversations: ${available || 'none'}`,
            );
        }
        rowIndex = wanted - 1;
    }
    return { rowIndex, name: names[rowIndex], row: rows[rowIndex] };
}

export function buildChatUrl() {
    return CHAT_URL;
}

/**
 * Make sure the chat SPA is the current page (COOKIE + navigateBefore:false = self-navigate).
 *
 * Returns `{ navigated, url }` so a caller can put the warm-tab state into its
 * own error hint: "was this the reused `site:douyin` tab or a fresh cold one"
 * is the first thing that separates a timeout from a broken page.
 */
export async function ensureChatPage(page, options = {}) {
    let currentUrl = '';
    if (page.getCurrentUrl) {
        try {
            currentUrl = (await page.getCurrentUrl()) || '';
        } catch {
            currentUrl = '';
        }
    }
    const navigated = !/https:\/\/www\.douyin\.com\/chat\b/.test(currentUrl);
    if (navigated) {
        if (DEBUG_TIMING) console.error(`[douyin im] chat navigate: from="${currentUrl || 'unknown'}"`);
        // The navigate itself cannot be interrupted; the only lever is the DOM
        // settle wait behind it, so it is sized from whatever budget is left.
        const settleMs = Number.isFinite(options.settleMs)
            ? Math.max(0, Math.min(500, options.settleMs))
            : 300;
        await page.goto(buildChatUrl(), { settleMs });
    } else if (DEBUG_TIMING) {
        console.error('[douyin im] chat page already open, no navigate');
    }
    // The list either just navigated (settled) or was already up; a long fixed
    // wait here is pure loss.
    await page.wait(0.15);
    return { navigated, url: currentUrl };
}

/**
 * Read the whole conversation list (scrolled, deduped) with the shared budget.
 * `remainingMs(reserve)` must be the command's own wall-clock ledger.
 *
 * The chat shell can be up while the virtual list is still mounting, and a slow
 * paint must never be reported as an empty inbox: retry once with whatever budget
 * is left before failing with 66 / 77.
 */
export async function loadConversations(page, remainingMs, commandLabel = 'douyin', options = {}) {
    const capMs = Number.isFinite(options.budgetMs) && options.budgetMs > 0 ? options.budgetMs : INBOX_LIST_BUDGET_MS;
    const reserveMs = Number.isFinite(options.reserveMs) ? options.reserveMs : 5000;
    const maxPasses = Number.isFinite(options.maxPasses) && options.maxPasses > 0
        ? options.maxPasses
        : INBOX_SCROLL_PASSES;
    // `matchText` is the group commands' shortcut: stop scrolling the moment the
    // conversation they were asked for is mounted. Without it the list is read
    // exactly as before (inbox / messages keep their full-collection behaviour).
    const matchText = String(options.matchText || '').trim();
    const { paint, scroll, hard } = splitInboxBudget(Math.min(capMs, remainingMs(reserveMs)));
    const read = async (paintMs, scrollMs, hardMs) => requireEvaluateObject(
        await page.evaluate(buildExtractInboxEvaluate(MAX_INBOX_LIMIT, paintMs, scrollMs, hardMs, matchText, maxPasses)),
        `${commandLabel} conversation list`,
    );
    let inbox = await read(paint, scroll, hard);
    if (!inbox.requiresAuth && (!Array.isArray(inbox.items) || !inbox.items.length) && remainingMs(6000) > 1200) {
        await page.wait(1.2);
        inbox = await read(600, 1200, Math.min(6000, remainingMs(3500)));
    }
    if (inbox.requiresAuth) {
        throw new AuthRequiredError('www.douyin.com', `${commandLabel} requires a logged-in browser session`);
    }
    const conversations = Array.isArray(inbox.items) ? inbox.items : [];
    if (!conversations.length) {
        throw new EmptyResultError(
            commandLabel,
            'No conversations were found; open https://www.douyin.com/chat in a logged-in browser first',
        );
    }
    return { conversations, inbox };
}

/**
 * Open one conversation and return the message-pane signature seen BEFORE the
 * click. Callers poll that signature for a change: the right pane keeps the
 * previous conversation's rows mounted, so "there are rows now" would read stale data.
 */
export async function openConversation(page, name, rowIndex, commandLabel = 'douyin') {
    const clicked = await page.evaluate(buildClickConversationByNameEvaluate(name));
    if (clicked && clicked.ok === true) {
        return clicked.sig ? String(clicked.sig) : '';
    }
    const byIndex = requireActionOk(
        await page.evaluate(buildClickConversationEvaluate(rowIndex)),
        `${commandLabel} open conversation`,
    );
    return byIndex.sig ? String(byIndex.sig) : '';
}

/**
 * Conversation list. Returns items as positional arrays
 * `[name, last_message, time, unread, type]` so no intermediate row object can
 * silently drop a column declared for this command.
 *
 * The list is a virtualized scroller: only ~11 of the conversations are mounted
 * at a time, so a single read silently truncates the inbox. `waitMs` polls for
 * the first paint (the SPA mounts late and renders raw numeric ids first), then
 * the list is scrolled to the end up to INBOX_SCROLL_PASSES times and every pass
 * is merged by conversation name. `truncated` is reported when the budget ran
 * out while the list could still scroll, so a partial inbox is never presented
 * as if it were complete.
 */
export function buildExtractInboxEvaluate(
    limit,
    waitMs = 0,
    scrollBudgetMs = 0,
    hardWaitMs = 0,
    matchText = '',
    maxPasses = INBOX_SCROLL_PASSES,
) {
    const wanted = String(matchText || '').replace(/[（(]\s*\d+\s*[）)]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    return `
    (async () => {
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      ${SCROLL_HELPER_SNIPPET}
      // The list mounts before nicknames resolve: a fresh tab first renders raw
      // numeric user ids as titles, then swaps in the remark/nickname.
      const titleOf = (row) => {
        const node = row.querySelector('[class*="conversationConversationItemtitle"]');
        return clean(node ? node.innerText.split('\\n')[0] : '');
      };
      const idLike = (name) => /^\\d{6,}$/.test(name.replace(/[（(]\\s*\\d+\\s*[）)]/g, ''));
      // Group commands only need one conversation: stop as soon as it is mounted
      // instead of scrolling the whole inbox first.
      const wanted = ${JSON.stringify(wanted)};
      const targetMounted = (rows) => Boolean(wanted) && rows.some(
        (row) => titleOf(row).replace(/[（(]\\s*\\d+\\s*[）)]/g, ' ').replace(/\\s+/g, ' ').trim().toLowerCase().includes(wanted),
      );
      const rowsNow = () => Array.from(document.querySelectorAll('${CONVERSATION_SELECTOR}'));
      // Two different waits: an unmounted list is a slow SPA (wait the whole
      // phase, never mistake it for an empty inbox), while uid-shaped titles only
      // get the short nickname window — a genuine uid nickname must not block.
      const paintDeadline = Date.now() + ${waitMs};
      const hardDeadline = Date.now() + ${hardWaitMs};
      for (;;) {
        const mounted = rowsNow();
        if (targetMounted(mounted)) break;
        if (!mounted.length) {
          if (Date.now() >= hardDeadline) break;
        } else if (!mounted.some((row) => idLike(titleOf(row)))) {
          break;
        } else if (Date.now() >= paintDeadline) {
          break;
        }
        await sleep(250);
      }
      const bodyText = document.body ? document.body.innerText : '';
      const isTime = (t) => /^(?:(?:刚刚|\\d+分钟前|\\d+小时前|\\d+天前|今天|昨天|前天|星期[一二三四五六日天]|\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}-\\d{1,2}|\\d{1,2}月\\d{1,2}日)(?:\\s+\\d{1,2}:\\d{2})?|\\d{1,2}:\\d{2})$/.test(t);
      const parseRow = (w) => {
        const titleNode = w.querySelector('[class*="conversationConversationItemtitle"]');
        const titleLines = titleNode ? titleNode.innerText.split('\\n').map(clean).filter(Boolean) : [];
        const wrapperLines = w.innerText.split('\\n').map(clean).filter(Boolean);
        const rawName = titleLines.length ? titleLines[0] : (wrapperLines[0] || '');
        const badge = rawName.match(/[（(]\\s*(\\d+)\\s*[）)]/);
        const unread = badge ? Number(badge[1]) : 0;
        const name = rawName.replace(/[（(]\\s*\\d+\\s*[）)]/g, '').trim() || rawName;
        // Title block is: name / [stray line] / time -> take the first time-like line.
        let time = titleLines.slice(1).find((line) => isTime(line)) || '';
        if (!time) time = wrapperLines.find((line) => isTime(line)) || '';
        const preview = wrapperLines.filter((line) => line !== rawName && line !== name && line !== time && !isTime(line) && !/^\\d{1,2}$/.test(line));
        // Group chats mount a composite commonConversationIcon* element; 1:1 chats
        // mount commonIMAvatar*. Neither element present = genuinely unknown.
        const groupIcon = Boolean(w.querySelector('[class*="commonConversationIcon"]'));
        const avatar = Boolean(w.querySelector('[class*="commonIMAvatar"]'));
        const type = groupIcon ? 'group' : (avatar ? 'direct' : 'unknown');
        return [name, preview.join(' ').trim(), time, unread, type];
      };
      const items = [];
      const seen = new Set();
      const collect = () => {
        for (const w of rowsNow()) {
          if (items.length >= ${limit}) return;
          const row = parseRow(w);
          const key = row[0] ? row[0] : ('unnamed:' + items.length);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(row);
        }
      };
      // Virtualized: scroll the list itself, one viewport at a time, merging each
      // pass by name. The list also lazy-loads, so "at the bottom right now" is
      // not proof of completeness: only a scrollHeight that stopped growing is.
      const container = scrollableAncestor(rowsNow()[0], 20)
        || document.querySelector('${CONVERSATION_LIST_SELECTOR}');
      // The tab is shared between commands (persistent site session), so the list
      // may still sit at the bottom from a previous run. Always start from the top:
      // collecting only from the leftover offset silently drops the oldest chats.
      if (container && container.scrollTop !== 0) {
        container.scrollTop = 0;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        await sleep(250);
      }
      const scrollDeadline = Date.now() + ${scrollBudgetMs};
      let passes = 0;
      let stableHeight = -1;
      let truncated = false;
      for (;;) {
        collect();
        if (items.length >= ${limit} || !container) break;
        // Target found: the caller only wanted this one conversation.
        if (targetMounted(rowsNow())) break;
        const remaining = container.scrollHeight - container.clientHeight - container.scrollTop;
        if (remaining <= 1) {
          if (container.scrollHeight <= stableHeight) break;
          stableHeight = container.scrollHeight;
          if (passes >= ${maxPasses} || Date.now() >= scrollDeadline) {
            truncated = true;
            break;
          }
          // Give the lazy loader a beat; if it mounts more, the next pass collects it.
          await sleep(${INBOX_SCROLL_WAIT_MS});
          passes += 1;
          continue;
        }
        if (passes >= ${maxPasses} || Date.now() >= scrollDeadline) {
          truncated = true;
          break;
        }
        const before = container.scrollTop;
        container.scrollTop = before + container.clientHeight;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        await sleep(${INBOX_SCROLL_WAIT_MS});
        passes += 1;
        if (container.scrollTop === before) break;
      }
      const bodyHead = bodyText.replace(/\\s+/g, ' ').slice(0, 160);
      // Only judge the login state when nothing at all rendered: a private message
      // whose text happens to contain "立即登录" must not turn into exit 77.
      const requiresAuth = items.length === 0
        && /扫码登录|请先登录|登录后查看|立即登录|登录注册/.test(bodyText);
      return { requiresAuth, items, truncated, url: location.href || '', bodyHead };
    })()
  `;
}

/**
 * Open a conversation. Douyin's chat list ignores a plain .click(); it needs the
 * full pointer sequence, so all five events go out on the wrapper element.
 *
 * Matching happens against the live list inside the same evaluation that clicks,
 * so a conversation list that reorders between read and click cannot make us open
 * the wrong chat. The list is first rewound to the top: the inbox extractor
 * leaves it scrolled, and only the mounted window can be matched by name.
 */
export function buildClickConversationByNameEvaluate(name) {
    return `
    (async () => {
      ${SIGNATURE_SNIPPET}
      ${SCROLL_HELPER_SNIPPET}
      const clean = (v) => String(v == null ? '' : v).replace(/[（(]\\s*\\d+\\s*[）)]/g, ' ').replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      const want = clean(${JSON.stringify(name)}).toLowerCase();
      const rowsNow = () => Array.from(document.querySelectorAll('${CONVERSATION_SELECTOR}'));
      const container = scrollableAncestor(rowsNow()[0], 20)
        || document.querySelector('${CONVERSATION_LIST_SELECTOR}');
      if (container && container.scrollTop !== 0) {
        container.scrollTop = 0;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        await sleep(350);
      }
      const named = rowsNow().map((row) => {
        const title = row.querySelector('[class*="conversationConversationItemtitle"]');
        const text = title ? title.innerText.split('\\n')[0] : '';
        return { row, name: clean(text) };
      });
      let hit = named.find((item) => item.name.toLowerCase() === want);
      if (!hit) hit = named.find((item) => item.name && item.name.toLowerCase().includes(want));
      if (!hit) return { ok: false, reason: 'conversation-not-found' };
      const row = hit.row;
      const sig = messageSignature();
      const rect = row.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const init = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
      row.dispatchEvent(new MouseEvent('pointerdown', init));
      row.dispatchEvent(new MouseEvent('mousedown', init));
      row.dispatchEvent(new MouseEvent('pointerup', init));
      row.dispatchEvent(new MouseEvent('mouseup', init));
      row.dispatchEvent(new MouseEvent('click', init));
      return { ok: true, sig };
    })()
  `;
}

/** Fallback: click the Nth conversation when no name matched (index mode). */
export function buildClickConversationEvaluate(index) {
    return `
    (() => {
      ${SIGNATURE_SNIPPET}
      const rows = Array.from(document.querySelectorAll('${CONVERSATION_SELECTOR}'));
      const row = rows[${index}];
      if (!row) return { ok: false, reason: 'row-not-found' };
      const sig = messageSignature();
      const rect = row.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const init = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
      row.dispatchEvent(new MouseEvent('pointerdown', init));
      row.dispatchEvent(new MouseEvent('mousedown', init));
      row.dispatchEvent(new MouseEvent('pointerup', init));
      row.dispatchEvent(new MouseEvent('mouseup', init));
      row.dispatchEvent(new MouseEvent('click', init));
      return { ok: true, sig };
    })()
  `;
}

/**
 * Visible message rows. Returns positional arrays `[sender, text, kind]`.
 * Text is the row text minus the sender line (and identity labels like 管理员).
 * `waitMs` polls until the message area is populated AND, when `expectSig` is given,
 * until its signature differs from the pre-click one. Otherwise a stale conversation
 * still mounted in the pane would be returned as if it were the requested one.
 *
 * The 1:1 (private) conversation DOM has no MessageBoxMessageTitletitleWrapper, so
 * `sender` is legitimately empty there; it is never guessed from the bubble side.
 */
export function buildExtractMessagesEvaluate(limit, waitMs = 0, expectSig = '') {
    return `
    (async () => {
      ${SIGNATURE_SNIPPET}
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      const expect = ${JSON.stringify(String(expectSig || ''))};
      const deadline = Date.now() + ${waitMs};
      const stale = () => {
        if (document.querySelectorAll('${MESSAGE_ROW_SELECTOR}').length === 0) return true;
        return Boolean(expect) && messageSignature() === expect;
      };
      while (Date.now() < deadline && stale()) {
        await sleep(200);
      }
      const bodyText = document.body ? document.body.innerText : '';
      const rows = Array.from(document.querySelectorAll('${MESSAGE_ROW_SELECTOR}'));
      const items = [];
      let lastSender = '';
      for (const row of rows) {
        if (items.length >= ${limit}) break;
        const senderNode = row.querySelector('[class*="MessageBoxMessageTitletitleWrapper"]');
        const senderLines = senderNode ? senderNode.innerText.split('\\n').map(clean).filter(Boolean) : [];
        let sender = senderLines.length ? senderLines[0] : '';
        // Douyin renders the name once per sender block; continuation rows carry
        // messageMessageBoxhideAvatar and only inherit the sender above them.
        const hidesAvatar = Boolean(row.querySelector('[class*="messageMessageBoxhideAvatar"]'));
        if (!sender && hidesAvatar && lastSender) sender = lastSender;
        if (sender) lastSender = sender;
        const rest = row.innerText.split('\\n').map(clean).filter(Boolean)
          .filter((line) => !senderLines.includes(line))
          // Read-receipt rows ("已读" / legacy "OK") render inside the text node.
          .filter((line) => !/^(已读|OK)$/.test(line));
        const text = rest.join(' ').trim();
        const nonText = !text || /^\\[/.test(text) || /^分享/.test(text);
        const kind = nonText ? 'non-text' : 'text';
        items.push([sender, text, kind]);
      }
      const bodyHead = bodyText.replace(/\\s+/g, ' ').slice(0, 160);
      // Same rule as the inbox: only fall back to the page-wide login regex when
      // the pane rendered nothing at all.
      const requiresAuth = items.length === 0
        && /扫码登录|请先登录|登录后查看|立即登录|登录注册/.test(bodyText);
      return { requiresAuth, items, url: location.href || '', bodyHead };
    })()
  `;
}

/**
 * Scroll the message viewport one screen towards OLDER history (read-only).
 *
 * The chat pane is a `flex-direction: column-reverse` virtual list: scrollTop 0 is
 * the newest message and older history lives at NEGATIVE scrollTop values, so
 * "up" is a subtraction. The previous implementation assigned scrollHeight
 * (positive), which the browser clamped to ~1px and therefore loaded nothing.
 * `before`/`after` let the caller break as soon as the scroller stops moving.
 */
export function buildScrollMessagesEvaluate() {
    return `
    (() => {
      ${SCROLL_HELPER_SNIPPET}
      const rows = Array.from(document.querySelectorAll('${MESSAGE_ROW_SELECTOR}'));
      if (!rows.length) return { ok: false, reason: 'no-message-rows' };
      const container = scrollableAncestor(rows[rows.length - 1], 20)
        || document.querySelector('${MESSAGE_LIST_SELECTOR}');
      if (!container) return { ok: false, reason: 'no-scroll-container' };
      const before = container.scrollTop;
      container.scrollTop = before - container.clientHeight;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
      return {
        ok: true,
        before,
        after: container.scrollTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
      };
    })()
  `;
}

// ---------------------------------------------------------------------------
// Group surface (announcements / members)
//
// Both live in the right pane of a group conversation. The pane is a Semi
// Design tab strip (chat / 公告 / 收藏 / 设置); the member list sits one level
// deeper behind the "群聊成员 500/1000" header of the 设置 tab. Every selector
// below was measured on the live page (2026-12-11) - none of them is a guess.
// A 1:1 conversation renders no tab strip at all, which is what makes the
// "this is not a group" error reliable.
// ---------------------------------------------------------------------------

export const GROUP_TAB_BAR_SELECTOR = 'div[class*="componentsRightPanelgroupTabs"]';
export const GROUP_TAB_SELECTOR = 'div[class*="semi-tabs-tab"]';
export const RIGHT_PANEL_HEADER_SELECTOR = '[class*="RightPanelHeadertitleContainer"]';

export const ANNOUNCEMENT_PAGE_SELECTOR = '[class*="RightPanelAnnouncementannouncementTabPage"]';
export const ANNOUNCEMENT_LIST_SELECTOR = '[class*="RightPanelAnnouncementlist"]';
export const ANNOUNCEMENT_CARD_SELECTOR = '[class*="RightPanelAnnouncementcard"]';
export const ANNOUNCEMENT_NAME_SELECTOR = '[class*="RightPanelAnnouncementnickname"]';
export const ANNOUNCEMENT_TIME_SELECTOR = '[class*="RightPanelAnnouncementtime"]';
export const ANNOUNCEMENT_CONTENT_SELECTOR = '[class*="RightPanelAnnouncementcontent"]';

export const MEMBER_OVERVIEW_SELECTOR = '[class*="GroupParticipantsoverviewcontainer"]';
export const MEMBER_OVERVIEW_DESC_SELECTOR = '[class*="GroupParticipantsoverviewdescription"]';
export const MEMBER_DETAIL_SELECTOR = '[class*="GroupParticipantsdetailparticipantsArea"]';
export const MEMBER_TITLE_SELECTOR = '[class*="GroupParticipantsdetailtitle"]';
export const MEMBER_SECTION_SELECTOR = '[class*="detailitemtitle"]';
export const MEMBER_ITEM_SELECTOR = '[class*="detailitemitem"]';
export const MEMBER_ITEM_NAME_SELECTOR = '[class*="detailitemname"]';
export const MEMBER_ITEM_ROLE_SELECTOR = '[class*="detailtagstags"]';

export const DEFAULT_ANNOUNCEMENT_LIMIT = 20;
export const MAX_ANNOUNCEMENT_LIMIT = 200;
export const DEFAULT_MEMBER_LIMIT = 50;
export const MAX_MEMBER_LIMIT = 500;

export const GROUP_PANEL_WAIT_MS = 3000;
export const GROUP_POLL_WAIT_MS = 200;
/** Panes mount before their data arrives; this is how long we let the first rows land. */
export const GROUP_FIRST_RENDER_WAIT_MS = 2500;
// The announcement list is read without any scrolling (it does not overflow), so
// there are no announcement scroll knobs here on purpose.
export const MEMBER_SCROLL_PASSES = 12;
export const MEMBER_SCROLL_WAIT_MS = 300;
export const MEMBER_SCROLL_BUDGET_MS = 6000;

/**
 * How many viewport-sized scroll passes are worth spending for `limit` rows.
 *
 * One pass mounts ~8-11 rows, and a background tab throttles the 300ms settle to
 * ~1s, so a pass costs real seconds. `--limit 50` needs ~7 passes; asking for 12
 * only ever burns budget when the list cannot fill the limit anyway.
 */
export function memberScrollPassesFor(limit) {
    const wanted = Number(limit) > 0 ? Number(limit) : 50;
    return Math.max(4, Math.min(MEMBER_SCROLL_PASSES, Math.ceil(wanted / 8) + 2));
}

/** The page-wide login wall is only meaningful when the tab strip is absent too. */
const LOGIN_WALL_PATTERN = '/扫码登录|请先登录|登录后查看|立即登录|登录注册/';

/**
 * Announcement card collector (browser side). Shared by the one-shot extractor and
 * the "open tab + extract" flow so the parsing rules exist exactly once.
 *
 * There is no scroll loop on purpose: a group keeps two or three announcements and
 * the list does not overflow (measured on both sample groups), so scrolling only
 * ever burned budget. A card that lands just after the first render is caught by
 * one short second look.
 */
const ANNOUNCEMENTS_COLLECTOR_SNIPPET = `
      const makeAnnouncementCollector = (limit, root) => {
        const scope = root || document;
        const items = [];
        const seen = new Set();
        const collect = () => {
          for (const card of Array.from(scope.querySelectorAll('${ANNOUNCEMENT_CARD_SELECTOR}'))) {
            if (items.length >= limit) return;
            const nameNode = card.querySelector('${ANNOUNCEMENT_NAME_SELECTOR}');
            const timeNode = card.querySelector('${ANNOUNCEMENT_TIME_SELECTOR}');
            const contentNode = card.querySelector('${ANNOUNCEMENT_CONTENT_SELECTOR}');
            const publisher = clean(nameNode ? nameNode.innerText : '');
            const time = clean(timeNode ? timeNode.innerText : '');
            const text = contentNode
              ? contentNode.innerText.split('\\n').map(clean).filter(Boolean).join(' ')
              : '';
            const key = publisher + '\\u001f' + time + '\\u001f' + text;
            if (seen.has(key)) continue;
            seen.add(key);
            items.push([publisher, time, text]);
          }
        };
        const cardsInDom = () => scope.querySelectorAll('${ANNOUNCEMENT_CARD_SELECTOR}').length;
        const collectSettled = async (deadline) => {
          collect();
          if (items.length > 0 && items.length < limit && Date.now() < deadline) {
            await sleep(Math.max(0, Math.min(180, deadline - Date.now())));
            collect();
          }
          return items;
        };
        return { items, collect, collectSettled, cardsInDom };
      };`;

/**
 * Is the RIGHT pane currently showing the requested conversation?
 *
 * Clicking a row updates the DOM asynchronously, and the pane keeps the previous
 * conversation marked as current until React swaps it. Polling this before clicking
 * a tab is what stops us from reading the previous group's announcements.
 */
export function buildActiveConversationEvaluate(name) {
    return `
    (() => {
      const clean = (v) => String(v == null ? '' : v).replace(/[（(]\\s*\\d+\\s*[）)]/g, ' ').replace(/\\s+/g, ' ').trim();
      const want = clean(${JSON.stringify(String(name || ''))}).toLowerCase();
      const rows = Array.from(document.querySelectorAll('${CONVERSATION_SELECTOR}'));
      const active = rows.find((row) => String(row.className || '').includes('curConversation'));
      const titleNode = active ? active.querySelector('[class*="conversationConversationItemtitle"]') : null;
      const current = titleNode ? clean(titleNode.innerText.split('\\n')[0]).toLowerCase() : '';
      const matches = Boolean(active) && Boolean(want) && (current === want || current.includes(want) || want.includes(current));
      return { ok: Boolean(active), active: current, want, matches };
    })()
  `;
}

/** Click one of the four group tabs (聊天 / 公告 / 收藏 / 设置) with the five-event sequence. */
export function buildClickGroupTabEvaluate(label) {
    const want = String(label || '');
    return `
    (() => {
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, '');
      const bar = document.querySelector('${GROUP_TAB_BAR_SELECTOR}');
      if (!bar) return { ok: false, reason: 'no-group-tabs' };
      const tabs = Array.from(document.querySelectorAll('${GROUP_TAB_SELECTOR}'));
      const tab = tabs.find((node) => clean(node.innerText) === ${JSON.stringify(want)});
      if (!tab) {
        return { ok: false, reason: 'tab-not-found', tabs: tabs.map((node) => clean(node.innerText)).filter(Boolean) };
      }
      const rect = tab.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const init = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
      tab.dispatchEvent(new MouseEvent('pointerdown', init));
      tab.dispatchEvent(new MouseEvent('mousedown', init));
      tab.dispatchEvent(new MouseEvent('pointerup', init));
      tab.dispatchEvent(new MouseEvent('mouseup', init));
      tab.dispatchEvent(new MouseEvent('click', init));
      return { ok: true };
    })()
  `;
}

/**
 * Probe the group surface: is the tab strip there, which tabs, does the wanted
 * pane exist yet, is the page a login wall. `paneSelector` '' disables the pane check.
 */
export function buildGroupContextProbeEvaluate(paneSelector) {
    const sel = String(paneSelector || '');
    return `
    (() => {
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim();
      const bar = document.querySelector('${GROUP_TAB_BAR_SELECTOR}');
      const tabs = Array.from(document.querySelectorAll('${GROUP_TAB_SELECTOR}')).map((node) => clean(node.innerText)).filter(Boolean);
      const pane = ${sel ? `document.querySelector(${JSON.stringify(sel)})` : 'null'};
      const header = document.querySelector('${RIGHT_PANEL_HEADER_SELECTOR}');
      const bodyText = document.body ? document.body.innerText : '';
      const hasTabBar = Boolean(bar);
      return {
        hasTabBar,
        tabs,
        header: clean(header ? header.innerText : ''),
        hasPane: Boolean(pane),
        bodyHead: bodyText.replace(/\\s+/g, ' ').slice(0, 160),
        requiresAuth: !hasTabBar && ${LOGIN_WALL_PATTERN}.test(bodyText),
        url: location.href || '',
      };
    })()
  `;
}

/**
 * Open the full member list: click the "群聊成员 500/1000" header of the 设置 tab.
 * That header is a navigation affordance (cursor: pointer) and opens the read-only
 * member panel - nothing here mutates the group.
 */
export function buildOpenMemberListEvaluate() {
    return `
    (() => {
      const overview = document.querySelector('${MEMBER_OVERVIEW_SELECTOR}');
      if (!overview) return { ok: false, reason: 'member-overview-missing' };
      const target = overview.querySelector('${MEMBER_OVERVIEW_DESC_SELECTOR}') || overview;
      const rect = target.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const init = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) => target.dispatchEvent(new MouseEvent(type, init)));
      return { ok: true };
    })()
  `;
}

/**
 * Announcements of the open group. Each card exposes publisher / time / body as
 * separate nodes, so the body is read from its own node instead of the card text
 * (which also carries the role tag).
 *
 * Positional rows `[publisher, time, text]`; body line breaks are collapsed to
 * single spaces (same convention as messages), nothing else is rewritten.
 */
export function buildExtractAnnouncementsEvaluate(limit, budgetMs, firstRenderMs) {
    return `
    (async () => {
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      const page = Array.from(document.querySelectorAll('${ANNOUNCEMENT_PAGE_SELECTOR}'))
        .find((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; }) || null;
      const bodyText = document.body ? document.body.innerText : '';
      const bodyHead = bodyText.replace(/\\s+/g, ' ').slice(0, 160);
      if (!page) {
        return { ok: false, reason: 'announcement-pane-missing', items: [], truncated: false, bodyHead };
      }
      const list = document.querySelector('${ANNOUNCEMENT_LIST_SELECTOR}') || page;
      const deadline = Date.now() + ${budgetMs};
      // Re-used tab = possibly re-used scroll offset; rewind so the row index always
      // starts at the newest announcement.
      if (list.scrollTop !== 0) {
        list.scrollTop = 0;
        list.dispatchEvent(new Event('scroll', { bubbles: true }));
        await sleep(120);
      }
      // The pane element mounts before its announcements arrive (they are fetched),
      // so collecting on the first sight of the pane reliably returns zero cards.
      const firstRenderUntil = Math.min(deadline, Date.now() + ${firstRenderMs});
      while (Date.now() < firstRenderUntil && !document.querySelector('${ANNOUNCEMENT_CARD_SELECTOR}')) {
        await sleep(100);
      }
      ${ANNOUNCEMENTS_COLLECTOR_SNIPPET}
      const { items, collectSettled, cardsInDom } = makeAnnouncementCollector(${limit});
      await collectSettled(deadline);
      // More cards in the DOM than collected (only possible through a dedupe) means
      // the visible list is not the whole list.
      return { ok: true, items, truncated: cardsInDom() > items.length, bodyHead };
    })()
  `;
}

/**
 * Members of the open group, positional rows `[name, role, userId]`.
 *
 * The list is virtualized behind a tall spacer, so it is scrolled a viewport at a
 * time and merged. Identity comes from the React fiber (`props.participant`), not
 * from the text: two members can share a name AND a role, and merging on
 * `name + role` silently dropped one of them. `role` is only ever a real value:
 * the member rows carry a tag node for 群主 / 管理员, and a tagless row is 成员
 * only when it sits under a "群成员(N人)" section header - otherwise it stays
 * empty rather than guessed.
 */
/**
 * Member extraction (browser side), shared by the one-shot extractor and the
 * "设置 -> 成员 -> extract" flow.
 *
 * The panel is a pure virtual list: ~11 rows are mounted, all N are in memory
 * (the spacer is N x row height), so every viewport-sized scrollpass really does
 * extend the window. The old code treated "no more to scroll" as "the list ended",
 * which is how a 500-member group came back as 4 rows; `remaining` is now returned
 * so the caller can tell a settled list from a still-laying-out one.
 */
const MEMBERS_EXTRACT_SNIPPET = `
      const extractMembersInner = async (area, limit, passes, waitMs, budgetMs, firstRenderMs) => {
        // Scope the title to THIS panel: a stale panel of the previously opened
        // group can still be in the DOM, and its count (e.g. 914) is not ours.
        const visible = (node) => {
          if (!node) return false;
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const panelRoot = area.closest('[class*="GroupParticipantsdetailtransitionWrapper"]')
          || area.parentElement
          || area;
        const titleNode = panelRoot.querySelector('${MEMBER_TITLE_SELECTOR}')
          || Array.from(document.querySelectorAll('${MEMBER_TITLE_SELECTOR}')).find(visible)
          || null;
        // The panel title carries the authoritative count: 群成员(500).
        const title = clean(titleNode ? titleNode.innerText : '');
        const countMatch = title.match(/(\\d+)/);
        const expected = countMatch ? Number(countMatch[1]) : 0;
        const items = [];
        const seen = new Set();
        const seenName = new Set();
        let section = '';
        // Identity is NOT in the DOM (no data-*, img.src is an opaque token): the
        // row's React fiber props carry {conversationId, participant:{userId,
        // secUid, role, ...}}. Try the row itself first, then its container and
        // grandparent - the panel has been re-implemented before and which node
        // owns the fiber is the one detail worth not hard-coding.
        const readParticipant = (node) => {
          let holder = node;
          for (let via = 0; via < 3 && holder; via += 1) {
            try {
              const fiberKey = Object.keys(holder).find((k) => k.indexOf('__reactFiber') === 0);
              let fiber = fiberKey ? holder[fiberKey] : null;
              for (let depth = 0; fiber && depth < 8; depth += 1) {
                const props = fiber.memoizedProps;
                const participant = props && props.participant;
                if (participant && (participant.userId || participant.secUid)) {
                  return { participant, via, depth };
                }
                fiber = fiber.return;
              }
            } catch (err) {
              // A detached / mid-unmount fiber can throw on property access.
            }
            holder = holder.parentElement;
          }
          return null;
        };
        // Self-proof counters: they travel back with the rows so a run can show
        // that the uid key did not swallow anyone (see group-members' debug line).
        const stats = { rows: 0, withUid: 0, withoutUid: 0, dupUid: 0, dupName: 0, nameCollision: 0, emptyName: 0, emptyNameWithUid: 0, via: {}, depth: {} };
        // Every distinct uid the PANEL actually rendered, across all passes. The
        // returned rows must be a subset of this set - that is the "did the dedupe
        // eat anybody" check, and it needs no second browser round-trip.
        const domUids = new Set();
        const collect = () => {
          const nodes = Array.from(area.querySelectorAll('${MEMBER_SECTION_SELECTOR}, ${MEMBER_ITEM_SELECTOR}'));
          for (const node of nodes) {
            if (items.length >= limit) return;
            if (node.matches('${MEMBER_SECTION_SELECTOR}')) {
              section = clean(node.innerText);
              continue;
            }
            const nameNode = node.querySelector('${MEMBER_ITEM_NAME_SELECTOR}');
            const roleNode = node.querySelector('${MEMBER_ITEM_ROLE_SELECTOR}');
            const name = clean(nameNode ? nameNode.innerText : '');
            const found = readParticipant(node);
            const participant = found ? found.participant : null;
            const userId = clean(participant && participant.userId != null ? participant.userId : '');
            const secUid = clean(participant && participant.secUid != null ? participant.secUid : '');
            if (!name) {
              stats.emptyName += 1;
              if (userId || secUid) stats.emptyNameWithUid += 1;
              continue;
            }
            const explicit = clean(roleNode ? roleNode.innerText : '');
            const role = explicit || (/^群成员/.test(section) ? '成员' : '');
            stats.rows += 1;
            if (userId || secUid) {
              stats.withUid += 1;
              domUids.add(userId || secUid);
              stats.via['via' + found.via] = (stats.via['via' + found.via] || 0) + 1;
              stats.depth['d' + found.depth] = (stats.depth['d' + found.depth] || 0) + 1;
            } else {
              stats.withoutUid += 1;
            }
            // Exact uid first; secUid is the same person under another id shape;
            // name+role is the old (lossy) key and now only a last resort.
            const key = userId ? 'u\\u001f' + userId : secUid ? 's\\u001f' + secUid : 'n\\u001f' + name + '\\u001f' + role;
            const nameKey = 'n\\u001f' + name + '\\u001f' + role;
            if (seen.has(key)) {
              if (userId || secUid) stats.dupUid += 1;
              else stats.dupName += 1;
              continue;
            }
            // New uid + already-taken name+role = exactly the pair the old key
            // collapsed into one row. Non-zero here means real people were lost.
            if ((userId || secUid) && seenName.has(nameKey)) stats.nameCollision += 1;
            seen.add(key);
            seenName.add(nameKey);
            // Never fabricate: a row without a usable uid ships an empty string.
            items.push([name, role, userId]);
          }
        };
        const deadline = Date.now() + budgetMs;
        // The browser tab can be re-used across commands, so the member pane may
        // still sit at the previous scroll offset: rewind it or the row order starts
        // mid-list. Scrolling is read-only.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (area.scrollTop === 0) break;
          area.scrollTop = 0;
          area.dispatchEvent(new Event('scroll', { bubbles: true }));
          await sleep(150);
        }
        const atTop = () => {
          const header = area.querySelector('${MEMBER_SECTION_SELECTOR}');
          return Boolean(header) && /^群主/.test(String(header.innerText || '').trim());
        };
        // The panel mounts empty: the spacer is laid out only after the first fetch
        // lands, so a freshly opened panel can show 3-4 rows with nothing to scroll.
        const firstRenderUntil = Math.min(deadline, Date.now() + firstRenderMs);
        let settleRounds = 0;
        let lastHeight = -1;
        for (;;) {
          const rendered = area.querySelectorAll('${MEMBER_ITEM_SELECTOR}').length;
          const height = area.scrollHeight;
          const complete = expected > 0 && rendered >= expected;
          const laidOut = height > area.clientHeight + 50;
          if (rendered > 0 && laidOut && height === lastHeight) settleRounds += 1;
          else settleRounds = 0;
          lastHeight = height;
          const anchored = atTop() && area.scrollTop === 0;
          if (rendered > 0 && laidOut && (complete || (anchored && settleRounds >= 2) || settleRounds >= 4)) break;
          if (Date.now() >= firstRenderUntil) break;
          await sleep(100);
        }
        collect();
        // Walk the virtual list one viewport at a time, collecting after every pass.
        let passesDone = 0;
        let stalledPasses = 0;
        for (;;) {
          if (items.length >= limit) break;
          if (expected > 0 && items.length >= expected) break;
          if (passesDone >= passes || Date.now() >= deadline) break;
          const before = area.scrollTop;
          const beforeCount = items.length;
          const remaining = area.scrollHeight - area.clientHeight - area.scrollTop;
          if (remaining <= 1) {
            // Nothing to scroll yet: the spacer may still be laying out. Two stalls
            // is the ceiling - never an unbounded wait on a panel that never grows.
            stalledPasses += 1;
            if (stalledPasses >= 2) break;
            await sleep(waitMs);
            collect();
            if (items.length > beforeCount) stalledPasses = 0;
            continue;
          }
          area.scrollTop = before + area.clientHeight;
          area.dispatchEvent(new Event('scroll', { bubbles: true }));
          await sleep(waitMs);
          passesDone += 1;
          collect();
          if (area.scrollTop === before && items.length === beforeCount) {
            stalledPasses += 1;
            if (stalledPasses >= 2) break;
          } else {
            stalledPasses = 0;
          }
        }
        collect();
        const remaining = area.scrollHeight - area.clientHeight - area.scrollTop;
        // The panel lists 群主, then 管理员, then 成员. A stable sort preserves a
        // clean top-down collection and repairs a stale window that was merged in.
        const rank = (role) => (role === '群主' ? 0 : role === '管理员' ? 1 : role === '成员' ? 2 : 3);
        items.sort((a, b) => rank(a[1]) - rank(b[1]));
        return {
          items,
          total: expected,
          title,
          atBottom: remaining <= 4,
          remaining,
          passesDone,
          fiber: {
            ...stats,
            // domUids = distinct ids the panel rendered; outUids = distinct ids
            // shipped. outUids <= domUids always; a gap means --limit cut the run.
            domUids: domUids.size,
            outUids: new Set(items.map((row) => row[2]).filter(Boolean)).size,
            outRows: items.length,
          },
        };
      };`;

export function buildExtractMembersEvaluate(limit, passes, waitMs, budgetMs, firstRenderMs) {
    return `
    (async () => {
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      const area = Array.from(document.querySelectorAll('${MEMBER_DETAIL_SELECTOR}'))
        .find((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; }) || null;
      const bodyHead = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 160);
      if (!area) return { ok: false, reason: 'member-pane-missing', items: [], truncated: false, total: 0, title: '', atBottom: false, bodyHead };
      t.pane = Date.now() - startedAt - t.open;
      ${MEMBERS_EXTRACT_SNIPPET}
      const state = await extractMembersInner(area, ${limit}, ${passes}, ${waitMs}, ${budgetMs}, ${firstRenderMs});
      return {
        ok: true,
        items: state.items,
        // Completeness is judged against the panel count, not against --limit: a
        // 500-member group asked for 5 rows is a partial membership list and must
        // say so. Without a count, "still had room to scroll" is the only signal.
        truncated: state.total > 0 ? state.items.length < state.total : state.remaining > 4,
        total: state.total,
        title: state.title,
        atBottom: state.atBottom,
        remaining: state.remaining,
        bodyHead,
      };
    })()
  `;
}

/**
 * Rewind the message pane to the newest message (scrollTop 0 of a column-reverse
 * list). Needed because two consecutive runs of the same command share one tab:
 * clicking a conversation that is ALREADY open does not remount the pane, so the
 * second run would start inside the older history the first run scrolled up.
 * Read-only scroll.
 */
export function buildResetMessagesScrollEvaluate() {
    return `
    (() => {
      ${SCROLL_HELPER_SNIPPET}
      const rows = Array.from(document.querySelectorAll('${MESSAGE_ROW_SELECTOR}'));
      if (!rows.length) return { ok: false, reason: 'no-message-rows' };
      const container = scrollableAncestor(rows[rows.length - 1], 20)
        || document.querySelector('${MESSAGE_LIST_SELECTOR}');
      if (!container) return { ok: false, reason: 'no-scroll-container' };
      const before = container.scrollTop;
      if (before !== 0) {
        container.scrollTop = 0;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
      return { ok: true, before, after: container.scrollTop };
    })()
  `;
}

// ---------------------------------------------------------------------------
// One-round-trip group flows
//
// Every `page.evaluate` here costs a full extension round-trip, and on a busy
// chat SPA that round-trip has been measured anywhere from 0.15s to double-digit
// seconds. The original commands polled the pane from Node (probe -> wait ->
// probe -> click -> probe -> click -> probe -> extract), which multiplied that
// cost by seven. These flows do the whole sequence INSIDE one page evaluation:
// wait for the right conversation, click the tab, wait for the pane, extract.
// The Node side keeps only the decisions (error mapping, retry, truncation).
// ---------------------------------------------------------------------------

/** Browser-side helpers shared by both group flows. */
function groupFlowHelpersSnippet(name) {
    return `
      ${SCROLL_HELPER_SNIPPET}
      const clean = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim();
      const nameClean = (v) => String(v == null ? '' : v).replace(/[（(]\\s*\\d+\\s*[）)]/g, ' ').replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      const bodyHead = () => (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 160).trim();
      const wantName = nameClean(${JSON.stringify(String(name || ''))}).toLowerCase();
      const nameMatches = (current) => Boolean(current) && Boolean(wantName)
        && (current === wantName || current.includes(wantName) || wantName.includes(current));
      const rowsNow = () => Array.from(document.querySelectorAll('${CONVERSATION_SELECTOR}'));
      const activeNow = () => {
        const rows = rowsNow();
        const active = rows.find((row) => String(row.className || '').includes('curConversation'));
        const node = active ? active.querySelector('[class*="conversationConversationItemtitle"]') : null;
        return node ? nameClean(node.innerText.split('\\n')[0]).toLowerCase() : '';
      };
      // A reused tab keeps the PREVIOUS group's right pane mounted, so a plain
      // querySelector can hit the stale copy (and read its member count / cards).
      // Only the node with layout is the live one.
      const pickVisible = (selector) => Array.from(document.querySelectorAll(selector))
        .find((node) => {
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }) || null;
      const barNow = () => pickVisible('${GROUP_TAB_BAR_SELECTOR}');
      const tabNodes = () => {
        const bar = barNow();
        return bar ? Array.from(bar.querySelectorAll('${GROUP_TAB_SELECTOR}')) : [];
      };
      const tabLabels = () => tabNodes().map((node) => String(node.innerText || '').replace(/\\s+/g, '')).filter(Boolean);
      // Labels straight from the DOM, layout or not. A hidden/0x0 pane (backgrounded
      // automation window, or a collapsed stale pane from the previous group) still
      // has the tab nodes: that proves "this IS a group, the pane just did not render"
      // and must never be reported as "this is not a group".
      const domTabLabels = () => Array.from(document.querySelectorAll('${GROUP_TAB_SELECTOR}'))
        .map((node) => String(node.innerText || '').replace(/\\s+/g, '')).filter(Boolean);
      const clickEl = (el) => {
        const rect = el.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2),
          button: 0,
        };
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
          .forEach((type) => el.dispatchEvent(new MouseEvent(type, init)));
      };
      const clickTab = (label) => {
        const tab = tabNodes().find((node) => String(node.innerText || '').replace(/\\s+/g, '') === label);
        if (!tab) return false;
        clickEl(tab);
        return true;
      };
      // Same five-event click as openConversation(), but in the SAME round-trip as
      // the read that follows it. Matched by name first; a numeric inbox index is
      // the fallback and only ever against a freshly rewound list.
      const openTargetConversation = async (rowIndex) => {
        const container = scrollableAncestor(rowsNow()[0], 20)
          || document.querySelector('${CONVERSATION_LIST_SELECTOR}');
        if (container && container.scrollTop !== 0) {
          container.scrollTop = 0;
          container.dispatchEvent(new Event('scroll', { bubbles: true }));
          await sleep(300);
        }
        const rows = rowsNow();
        const named = rows.map((row) => {
          const node = row.querySelector('[class*="conversationConversationItemtitle"]');
          return { row, name: nameClean(node ? node.innerText.split('\\n')[0] : '').toLowerCase() };
        });
        let hit = named.find((item) => item.name && item.name === wantName);
        if (!hit) hit = named.find((item) => item.name && item.name.includes(wantName));
        if (!hit && rowIndex >= 0 && rows[rowIndex]) hit = { row: rows[rowIndex] };
        if (!hit || !hit.row) return false;
        clickEl(hit.row);
        return true;
      };`;
}

/**
 * Wait for the conversation (already clicked by openConversation), click the 公告
 * tab and read the announcements - one page round-trip.
 *
 * `activeWaitMs` is spent confirming the RIGHT pane belongs to this conversation:
 * the pane keeps the previous group mounted until React swaps it, and clicking a
 * tab in that window reads the wrong group's announcements.
 */
export function buildOpenAnnouncementsFlowEvaluate(name, limit, activeWaitMs, firstRenderMs, cardWaitMs, budgetMs, rowIndex = -1) {
    return `
    (async () => {
      ${groupFlowHelpersSnippet(name)}
      const startedAt = Date.now();
      const deadline = startedAt + ${budgetMs};
      const t = { open: 0, tab: 0, pane: 0, extract: 0 };
      if (!(await openTargetConversation(${rowIndex}))) {
        return { ok: false, reason: 'conversation-not-found', activeMatched: false, tabs: tabLabels(), bodyHead: bodyHead() };
      }
      const activeUntil = Math.min(deadline, Date.now() + ${activeWaitMs});
      while (Date.now() < activeUntil && !nameMatches(activeNow())) await sleep(120);
      const activeMatched = nameMatches(activeNow());
      t.open = Date.now() - startedAt;
      if (!barNow()) {
        return {
          ok: false,
          reason: 'not-group',
          requiresAuth: ${LOGIN_WALL_PATTERN}.test(document.body ? document.body.innerText : ''),
          activeMatched,
          tabs: tabLabels(),
          bodyHead: bodyHead(),
        };
      }
      const waitFor = async (selector, ms) => {
        const until = Math.min(deadline, Date.now() + ms);
        while (Date.now() < until && !pickVisible(selector)) await sleep(100);
        return Boolean(pickVisible(selector));
      };
      if (!clickTab('公告')) {
        return { ok: false, reason: 'tab-not-found', activeMatched, tabs: tabLabels(), bodyHead: bodyHead() };
      }
      let paneOk = await waitFor('${ANNOUNCEMENT_PAGE_SELECTOR}', Math.min(1500, ${firstRenderMs}));
      let cardsOk = paneOk && await waitFor('${ANNOUNCEMENT_CARD_SELECTOR}', ${cardWaitMs});
      // Re-used tab: when the strip already sits on 公告, clicking it again does NOT
      // remount the pane, so the cards of this group never arrive. Bounce through
      // 聊天 once - that is the only reliable way to force the fetch.
      let attempts = 1;
      if (!cardsOk && Date.now() + 1200 < deadline) {
        clickTab('聊天');
        await sleep(200);
        clickTab('公告');
        attempts += 1;
        paneOk = await waitFor('${ANNOUNCEMENT_PAGE_SELECTOR}', Math.min(1500, ${firstRenderMs}));
        cardsOk = paneOk && await waitFor('${ANNOUNCEMENT_CARD_SELECTOR}', ${cardWaitMs});
      }
      t.tab = Date.now() - startedAt - t.open;
      if (!paneOk) {
        return { ok: false, reason: 'announcement-pane-missing', activeMatched, attempts, tabs: tabLabels(), bodyHead: bodyHead() };
      }
      ${ANNOUNCEMENTS_COLLECTOR_SNIPPET}
      // Read from the LIVE pane only: a stale copy of the previous group's pane can
      // still be mounted and would hand back the wrong announcements.
      const paneEl = pickVisible('${ANNOUNCEMENT_PAGE_SELECTOR}');
      const { items, collectSettled, cardsInDom } = makeAnnouncementCollector(${limit}, paneEl);
      await collectSettled(deadline);
      t.extract = Date.now() - startedAt - t.open - t.tab;
      return {
        ok: true,
        items,
        truncated: cardsInDom() > items.length,
        activeMatched,
        attempts,
        timings: t,
        tabs: tabLabels(),
        bodyHead: bodyHead(),
      };
    })()
  `;
}

/**
 * Wait for the conversation, open 设置 -> the member page and extract the list -
 * one page round-trip.
 *
 * `remount` = true skips the "is this the right conversation" wait (it is already
 * known) and instead forces a fresh mount with 聊天 -> 设置, which is the only thing
 * that recovers a panel stuck on its first 3-4 rows.
 */
export function buildCollectMembersFlowEvaluate(
    name,
    limit,
    passes,
    waitMs,
    budgetMs,
    firstRenderMs,
    activeWaitMs,
    remount = false,
    rowIndex = -1,
) {
    const waitForConversation = remount
        ? '      let activeMatched = true;'
        : `      if (!(await openTargetConversation(${rowIndex}))) {
        return { ok: false, stage: 'open', reason: 'conversation-not-found', activeMatched: false, tabs: tabLabels(), bodyHead: bodyHead() };
      }
      const activeUntil = Math.min(deadline, Date.now() + ${activeWaitMs});
      while (Date.now() < activeUntil && !nameMatches(activeNow())) await sleep(120);
      const activeMatched = nameMatches(activeNow());`;
    const switchToSettings = remount
        ? `      // Fresh mount: 聊天 then 设置. A slow panel keeps its 3-4 first rows otherwise.
      clickTab('聊天');
      await sleep(180);
      const settingsClicked = clickTab('设置');
      await sleep(220);`
        : "      const settingsClicked = clickTab('设置');";
    return `
    (async () => {
      ${groupFlowHelpersSnippet(name)}
      const startedAt = Date.now();
      const deadline = startedAt + ${budgetMs};
      const t = { open: 0, pane: 0, extract: 0 };
${waitForConversation}
      const hereUrl = () => (location.href || '');
      // A group can have its tab strip in the DOM yet laid out at 0x0 (backgrounded
      // automation window) or a stale collapsed pane still mounted from the previous
      // group. That is a RENDER problem and must not be reported as "not a group":
      // only a strip that is genuinely absent from the DOM proves a 1:1 conversation.
      const barInDom = Boolean(document.querySelector('${GROUP_TAB_BAR_SELECTOR}'));
      if (!barNow()) {
        if (barInDom) {
          return {
            ok: false,
            stage: 'tabs',
            reason: 'panel-not-rendered',
            activeMatched,
            barInDom,
            tabs: tabLabels(),
            tabsInDom: domTabLabels(),
            url: hereUrl(),
            bodyHead: bodyHead(),
          };
        }
        return {
          ok: false,
          stage: 'tabs',
          reason: 'not-group',
          requiresAuth: ${LOGIN_WALL_PATTERN}.test(document.body ? document.body.innerText : ''),
          activeMatched,
          barInDom,
          tabs: tabLabels(),
          tabsInDom: domTabLabels(),
          url: hereUrl(),
          bodyHead: bodyHead(),
        };
      }
${switchToSettings}
      t.open = Date.now() - startedAt;
      if (!settingsClicked && !pickVisible('${MEMBER_OVERVIEW_SELECTOR}')) {
        return { ok: false, stage: 'tabs', reason: 'tab-not-found', activeMatched, barInDom, tabs: tabLabels(), tabsInDom: domTabLabels(), url: hereUrl(), bodyHead: bodyHead() };
      }
      const waitOverview = async (ms) => {
        const until = Math.min(deadline, Date.now() + ms);
        while (Date.now() < until && !pickVisible('${MEMBER_OVERVIEW_SELECTOR}')) await sleep(100);
        return pickVisible('${MEMBER_OVERVIEW_SELECTOR}');
      };
      let attempts = 1;
      let overview = await waitOverview(${firstRenderMs});
      // A warm tab leaves the previous group's pane mounted and a 设置 click can be
      // swallowed while React swaps panes, so the strip silently stays on 聊天. One
      // 聊天 -> 设置 bounce remounts the pane and re-triggers the fetch; it happens
      // inside this round-trip, so it costs no extra extension call.
      if (!overview && Date.now() + 1200 < deadline) {
        clickTab('聊天');
        await sleep(150);
        if (clickTab('设置')) {
          attempts += 1;
          overview = await waitOverview(Math.min(${firstRenderMs}, Math.max(800, deadline - Date.now())));
        }
      }
      if (!overview) {
        return {
          ok: false,
          stage: 'overview',
          reason: 'member-overview-missing',
          activeMatched,
          attempts,
          barInDom,
          tabs: tabLabels(),
          tabsInDom: domTabLabels(),
          url: hereUrl(),
          bodyHead: bodyHead(),
        };
      }
      // The "群聊成员 500/1000" header is the read-only entry to the full list;
      // 邀请 / 移除 sit next to it and are never touched.
      clickEl(overview.querySelector('${MEMBER_OVERVIEW_DESC_SELECTOR}') || overview);
      const waitDetail = async (ms) => {
        const until = Math.min(deadline, Date.now() + ms);
        while (Date.now() < until && !pickVisible('${MEMBER_DETAIL_SELECTOR}')) await sleep(100);
        return pickVisible('${MEMBER_DETAIL_SELECTOR}');
      };
      let area = await waitDetail(${firstRenderMs});
      if (!area && Date.now() + 1200 < deadline) {
        // Same story one level deeper: the list is fetched on click and can stall
        // behind a busy renderer. Re-click the header once before giving up.
        clickEl(overview.querySelector('${MEMBER_OVERVIEW_DESC_SELECTOR}') || overview);
        attempts += 1;
        area = await waitDetail(Math.min(${firstRenderMs}, Math.max(800, deadline - Date.now())));
      }
      if (!area) {
        return { ok: false, stage: 'detail', reason: 'member-pane-missing', activeMatched, attempts, barInDom, tabs: tabLabels(), tabsInDom: domTabLabels(), url: hereUrl(), bodyHead: bodyHead() };
      }
      t.pane = Date.now() - startedAt - t.open;
      ${MEMBERS_EXTRACT_SNIPPET}
      const state = await extractMembersInner(
        area,
        ${limit},
        ${passes},
        ${waitMs},
        Math.max(0, deadline - Date.now()),
        ${firstRenderMs},
      );
      t.extract = Date.now() - startedAt - t.open - t.pane;
      return {
        ok: true,
        items: state.items,
        total: state.total,
        title: state.title,
        atBottom: state.atBottom,
        remaining: state.remaining,
        // How much of the scroll-pass budget was actually spent: a run that used
        // it all is time-limited, so a remount would only restart the same clock.
        passesDone: state.passesDone,
        // Dedupe self-proof (uid hits / name collisions) - tiny, and only ever
        // printed when OPENCLI_DY_DEBUG=1.
        fiber: state.fiber,
        activeMatched,
        // 1 = the pane mounted on the first 设置 click; 2 = a bounce/re-click was needed.
        attempts,
        timings: t,
        tabs: tabLabels(),
        tabsInDom: domTabLabels(),
        url: hereUrl(),
        bodyHead: bodyHead(),
      };
    })()
  `;
}
