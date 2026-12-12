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
    // Additive `scanLimit` (group-send --limit-guard): bounds how many conversation
    // rows the read-only lookup may collect. Absent = MAX_INBOX_LIMIT, i.e. the exact
    // behaviour every existing caller already has.
    const scanLimit = Number.isFinite(options.scanLimit) && options.scanLimit > 0
        ? Math.floor(options.scanLimit)
        : MAX_INBOX_LIMIT;
    const { paint, scroll, hard } = splitInboxBudget(Math.min(capMs, remainingMs(reserveMs)));
    const read = async (paintMs, scrollMs, hardMs) => requireEvaluateObject(
        await page.evaluate(buildExtractInboxEvaluate(scanLimit, paintMs, scrollMs, hardMs, matchText, maxPasses)),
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

// ---------------------------------------------------------------------------
// Send surface (group-send) - the first command in this repo that writes.
//
// Everything below is written for one property first: one call may never post the
// same message twice, and a caller must never be told "retry" when the message may
// already be on the server. The chat editor is a Slate contenteditable
// (data-slate-editor=true): assigning textContent/innerHTML does NOT reach its
// model, so the only accepted way to type is document.execCommand('insertText'),
// and the only honest proof that the model took it is the send button turning red.
// Every step re-reads the DOM; nothing is assumed to have worked because the
// previous call returned.
// ---------------------------------------------------------------------------

export const SEND_BUDGET_MS = 30000;
/** Conservative cap: the front end declares no maxlength, the server limit is unverified. */
export const MAX_SEND_CHARS = 500;
/** A flow that gets less than this cannot open the chat and type safely. */
export const MIN_SEND_FLOW_BUDGET_MS = 8000;
export const SEND_ACTIVE_WAIT_MS = 2000;
export const SEND_EDITOR_WAIT_MS = 6000;
/** How long Slate gets to commit the inserted text (the button turning red). */
export const SEND_INSERT_WAIT_MS = 2000;
/** First click: give the new row this long before the fallback click is considered. */
export const SEND_CLICK_VERIFY_WAIT_MS = 6000;
/**
 * The real verification window, measured from the FIRST click.
 *
 * 5s was measured to be a lie: a busy group pushes our row off the top within
 * seconds and a slow client renders it late, so a delivered message was reported
 * as "unknown" - and "unknown" is exactly what invites a duplicate send.
 */
export const SEND_VERIFY_WAIT_MS = 15000;
/** Poll cadence inside that window: every poll re-scans the mounted rows. */
export const SEND_VERIFY_POLL_MS = 300;

/** How long the pane gets to swap to the target conversation before we refuse. */
export const SEND_PANE_WAIT_MS = 3000;

export const SEND_EDITOR_SELECTOR = 'div.messageEditorinputArea[contenteditable="true"][data-slate-editor="true"]';
export const SEND_EDITOR_CONTAINER_SELECTOR = '[class*="messageEditorimChatEditorContainer"]';
export const SEND_BUTTON_SELECTOR = 'svg.messageMsgInputpublishBtn.e2e-send-msg-btn';
/** The only "this button is usable" marker: an extra class (there is no disabled attribute). */
export const SEND_BUTTON_ENABLED_CLASS = 'messageMsgInputpublishRedBtn';
export const SEND_RETRY_SELECTOR = '[class*="ContentSideSendStatusretry"]';
export const MESSAGE_TEXT_SELECTOR = '[class*="TextMessageTextpureText"]';
export const MESSAGE_ROW_ID_SELECTOR = '[data-message-server-id]';
export const MESSAGE_BOX_SELECTOR = 'div[class*="messageMessageBoxmessageBox"][data-message-server-id]';

/**
 * Validate the text once, here, so every entry point (dry-run included) rejects an
 * unusable message with the same exit code instead of failing mid-flow.
 *
 * Length is the raw JS string length, so an emoji counts 2: that makes the 500 cap
 * stricter than a code-point count, never looser.
 */
export function normalizeSendText(value) {
    const text = typeof value === 'string' ? value : String(value ?? '');
    // A message made only of zero-width characters renders as an empty bubble, and
    // trim() does not remove them.
    const visible = text.replace(/[\u200b\u200c\u200d\ufeff]/g, '').trim();
    if (!visible) {
        throw new ArgumentError('douyin group-send requires a non-empty message text');
    }
    if (text.length > MAX_SEND_CHARS) {
        throw new ArgumentError(
            `douyin group-send text is ${text.length} chars, over the ${MAX_SEND_CHARS} limit `
            + '(the front end has no maxlength, so this is a client-side guard)',
        );
    }
    return text;
}

/** Browser-side helpers shared by the probe (read-only) and the send flow. */
function sendFlowHelpersSnippet(name) {
    return `
      ${groupFlowHelpersSnippet(name)}
      // Slate renders an empty paragraph as U+200B: strip zero-width characters
      // before comparing, or both "is it empty" and "is it my text" are wrong.
      const stripSendText = (v) => String(v == null ? '' : v).replace(/[\\u200b\\u200c\\u200d\\ufeff]/g, '').replace(/\\s+/g, ' ').trim();
      // Verification compares with ALL whitespace removed: Douyin renders a multi-
      // line message as several paragraphs, so textContent loses the line breaks.
      // A false "unknown" out of that would invite a duplicate send.
      const matchNorm = (v) => stripSendText(v).replace(/\\s+/g, '');
      const editorSel = '${SEND_EDITOR_SELECTOR}';
      const buttonSel = '${SEND_BUTTON_SELECTOR}';
      const hasLayout = (node) => {
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      // Layout is NOT a requirement for "the editor is there": in an occluded /
      // backgrounded window Chrome defers layout of a freshly mounted node, so the
      // same selector reports 1 hit and 0 visible and shows 756x44 seconds later
      // (measured). Prefer the laid-out node, fall back to the single hit.
      const firstOrVisible = (selector) => {
        const nodes = Array.from(document.querySelectorAll(selector));
        return nodes.find(hasLayout) || nodes[0] || null;
      };
      const findEditor = () => firstOrVisible(editorSel);
      const findSendButton = () => firstOrVisible(buttonSel);
      // Why the editor is missing has three different causes (wrong selector / not
      // mounted yet / mounted at 0x0 in a backgrounded window); the counts below
      // are what separates them without another round-trip.
      const sendDiagnostics = () => ({
        editor_sel_count: document.querySelectorAll(editorSel).length,
        editor_visible_count: Array.from(document.querySelectorAll(editorSel)).filter(hasLayout).length,
        button_sel_count: document.querySelectorAll(buttonSel).length,
        doc_size: (document.documentElement ? document.documentElement.clientWidth : 0) + 'x'
          + (document.documentElement ? document.documentElement.clientHeight : 0),
        has_focus: document.hasFocus(),
        in_iframe: window.top !== window.self,
      });
      const buttonEnabled = (btn) => {
        if (!btn) return false;
        if (btn.classList.contains('${SEND_BUTTON_ENABLED_CLASS}')) return true;
        const opacity = Number.parseFloat(window.getComputedStyle(btn).opacity);
        return Number.isFinite(opacity) && opacity >= 0.99;
      };
      // The list is column-reverse: the FIRST mounted row is the newest message.
      const messageRows = () => {
        const boxes = Array.from(document.querySelectorAll('${MESSAGE_BOX_SELECTOR}'));
        return boxes.length ? boxes : Array.from(document.querySelectorAll('${MESSAGE_ROW_ID_SELECTOR}'));
      };
      const messageIdOf = (row) => String(row.getAttribute('data-message-server-id') || '');
      const messageTextOf = (row) => {
        const node = row.querySelector('${MESSAGE_TEXT_SELECTOR}');
        return stripSendText(node ? node.textContent : '');
      };
      const retryMarkerCount = () => document.querySelectorAll('${SEND_RETRY_SELECTOR}').length;
      const editorValue = (editor) => stripSendText(editor ? editor.textContent : '');
      // Pane identity without layout: the mounted message ids belong to whichever
      // conversation the pane is actually showing, so switching chats changes them.
      const paneSignature = () => {
        const rows = messageRows();
        if (!rows.length) return '0|';
        return rows.length + '|' + rows.slice(0, 3).map(messageIdOf).join(',');
      };
      // execCommand writes into the element that owns the selection, so the editor
      // must really be focused - this is the same thing a user click does.
      const focusEditor = (editor) => {
        const container = editor.closest('${SEND_EDITOR_CONTAINER_SELECTOR}') || editor.parentElement;
        if (container) clickEl(container);
        if (document.activeElement !== editor) {
          try { editor.focus(); } catch { /* verified by the caller */ }
        }
        if (document.activeElement !== editor) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }
        return document.activeElement === editor;
      };`;
}

/**
 * Read-only probe of the send target: opens the conversation, then reports whether
 * an editor and a send button exist and whether the editor is empty.
 *
 * It types NOTHING and clicks NO button: writing into the editor leaves a draft
 * behind (.ConversationItemHintdraftHintTag proves drafts persist server-side), so
 * a dry-run that "only previews" must not touch it either.
 */
export function buildSendTargetProbeEvaluate(name, rowIndex = -1, budgetMs = 7000) {
    return `
    (async () => {
      ${sendFlowHelpersSnippet(name)}
      const startedAt = Date.now();
      const deadline = startedAt + ${budgetMs};
      // The composer is a SINGLETON: it never reveals which conversation the pane
      // behind it shows. When the target was not already open, the mounted message
      // ids must change, or React has not swapped the pane and anything typed
      // would land in the previous chat.
      const prevActive = activeNow();
      const prevSig = paneSignature();
      if (!(await openTargetConversation(${rowIndex}))) {
        return { ok: false, stage: 'open', reason: 'conversation-not-found', activeMatched: false, bodyHead: bodyHead() };
      }
      const activeUntil = Math.min(deadline, Date.now() + ${SEND_ACTIVE_WAIT_MS});
      while (Date.now() < activeUntil && !nameMatches(activeNow())) await sleep(120);
      const activeMatched = nameMatches(activeNow());
      if (!nameMatches(prevActive)) {
        const paneUntil = Math.min(deadline, Date.now() + ${SEND_PANE_WAIT_MS});
        while (Date.now() < paneUntil && paneSignature() === prevSig) await sleep(120);
        if (paneSignature() === prevSig) {
          return {
            ok: false, stage: 'pane', reason: 'pane-not-switched', activeMatched,
            pane_sig: prevSig, url: location.href || '', bodyHead: bodyHead(), diagnostics: sendDiagnostics(),
          };
        }
      }
      let editor = findEditor();
      const editorUntil = Math.min(deadline, Date.now() + ${SEND_EDITOR_WAIT_MS});
      while (!editor && Date.now() < editorUntil) { await sleep(150); editor = findEditor(); }
      if (!editor) {
        const requiresAuth = ${LOGIN_WALL_PATTERN}.test(document.body ? document.body.innerText : '');
        return {
          ok: false,
          stage: 'editor',
          reason: requiresAuth ? 'requires-auth' : 'editor-missing',
          requiresAuth,
          activeMatched,
          url: location.href || '',
          bodyHead: bodyHead(),
          diagnostics: sendDiagnostics(),
        };
      }
      const button = findSendButton();
      const draft = editorValue(editor);
      return {
        ok: true,
        activeMatched,
        group_name: activeNow(),
        is_group_dom: Boolean(barNow()),
        editor_found: true,
        button_found: Boolean(button),
        button_enabled: buttonEnabled(button),
        editor_empty: draft === '',
        draft_head: draft.slice(0, 60),
        url: location.href || '',
      };
    })()
  `;
}

/**
 * The page-side "did our message land" scan, as source text: it is embedded in the
 * send flow AND in the offline unit test, so the predicate the test proves is the one
 * that ships (there is no second copy to drift).
 *
 * `beforeIds` is the SET of every server id mounted before the click: "new" means
 * "not in that set", never "differs from the top row", so an identical message that
 * was already in history can never be mistaken for this call.
 */
export function buildSendVerifyScanSnippet() {
    return `
      const scan = () => {
        const rows = messageRows();
        const fresh = rows.filter((row) => !beforeIds.has(messageIdOf(row)));
        // Every fresh row whose text is ours, at WHATEVER position: in a live group
        // another member's message lands above ours within seconds, so requiring the
        // top row would report a delivered message as "unknown".
        const mineRows = fresh.filter((row) => matchNorm(messageTextOf(row)) === textFlat);
        const mine = mineRows.length ? mineRows[0] : null;
        return {
          rows: rows.length,
          fresh: fresh.length,
          topId: rows.length ? messageIdOf(rows[0]) : '',
          mineId: mine ? messageIdOf(mine) : '',
          mineCount: mineRows.length,
          mineIds: mineRows.map(messageIdOf),
          minePosition: mine ? rows.indexOf(mine) : -1,
          mineRetry: mine ? Boolean(mine.querySelector('${SEND_RETRY_SELECTOR}')) : false,
          retry: retryMarkerCount(),
          editorValue: editorValue(editor),
        };
      };`;
}

/**
 * Turn one scan into the honest verdicts. It deliberately lives as a plain function
 * outside the page string and is embedded with Function.prototype.toString: the
 * offline unit test calls this same function with a stub DOM, so the assertions run
 * against shipped logic instead of a re-implementation.
 *
 * verdict: 'sent' | 'failed' | 'duplicated' | 'unknown'
 *
 * 'unknown' never means "failed": likely_sent=true means the editor was consumed, so
 * the click very probably posted and the caller must look in the group first.
 */
export function decideSendOutcome(scan, ctx = {}) {
    const retryBefore = Number.isFinite(ctx.retryBefore) ? ctx.retryBefore : 0;
    // Two or more fresh rows carrying our text: this call posted twice.
    if (scan.mineCount > 1) {
        return { verdict: 'duplicated', reason: 'duplicated-send', duplicates: scan.mineCount, message_ids: scan.mineIds };
    }
    // Our own row carries Douyin's retry marker: Douyin says this one was not delivered.
    if (scan.mineId && scan.mineRetry) {
        return { verdict: 'failed', reason: 'send-failed', message_id: scan.mineId, retry: scan.retry };
    }
    if (scan.mineId) {
        return {
            verdict: 'sent',
            message_id: scan.mineId,
            // 1-based (1 = the newest row); the 0-based DOM index stays internal.
            matched_position: scan.minePosition + 1,
            editor_cleared: scan.editorValue === '',
        };
    }
    // A retry marker that was not mounted before the click, with no row of ours yet:
    // Douyin failed the send without rendering our text.
    if (scan.retry > retryBefore) {
        return { verdict: 'failed', reason: 'send-failed', message_id: '', retry: scan.retry, retry_before: retryBefore };
    }
    return {
        verdict: 'unknown',
        reason: scan.fresh > 0 ? 'unverified-after-new-rows' : 'unverified-no-new-message',
        likely_sent: scan.editorValue === '',
    };
}

/**
 * The whole confirm sequence in ONE page round-trip: open the conversation, prove
 * the pane belongs to it, focus the editor, type through Slate, wait for the button
 * to turn red, click once, and prove a new message row with our text appeared.
 *
 * The returned `status` is the part that matters to the caller:
 *   'nothing-sent' - failed before/at insert; nothing was posted (safe to retry)
 *   'failed'       - Douyin's own retry marker on our row: definitely not delivered
 *   'unknown'      - the click happened and no new row was seen: MAY have been sent
 *   'duplicated'   - more than one fresh row carries our text: STOP, do not resend
 * The caller must never turn 'unknown' into a retry.
 */
export function buildSendMessageFlowEvaluate(name, text, rowIndex = -1, budgetMs = 22000, timings = {}, replaceDraft = false) {
    const activeWaitMs = Number.isFinite(timings.activeWaitMs) ? timings.activeWaitMs : SEND_ACTIVE_WAIT_MS;
    const editorWaitMs = Number.isFinite(timings.editorWaitMs) ? timings.editorWaitMs : SEND_EDITOR_WAIT_MS;
    const insertWaitMs = Number.isFinite(timings.insertWaitMs) ? timings.insertWaitMs : SEND_INSERT_WAIT_MS;
    const clickVerifyMs = Number.isFinite(timings.clickVerifyMs) ? timings.clickVerifyMs : SEND_CLICK_VERIFY_WAIT_MS;
    const verifyMs = Number.isFinite(timings.verifyMs) ? timings.verifyMs : SEND_VERIFY_WAIT_MS;
    // A leftover draft from an earlier failed attempt must not block a resend, but
    // clearing a REAL draft would destroy the user's text: only a draft that is
    // literally this same message may be replaced, and only when asked to.
    const replaceDraftFlag = replaceDraft === true;
    return `
    (async () => {
      ${sendFlowHelpersSnippet(name)}
      const startedAt = Date.now();
      const deadline = startedAt + ${budgetMs};
      const text = ${JSON.stringify(String(text))};
      const textFlat = matchNorm(text);
      const urlNow = () => (location.href || '');

      // ---- 1. open the conversation -----------------------------------------
      // Typing into a stale right pane would post into the previously open chat,
      // so the ACTIVE conversation has to match AND the pane has to have swapped
      // (the composer is a singleton, it does not identify its conversation).
      const prevActive = activeNow();
      const prevSig = paneSignature();
      if (!(await openTargetConversation(${rowIndex}))) {
        return { ok: false, stage: 'open', reason: 'conversation-not-found', status: 'nothing-sent', bodyHead: bodyHead() };
      }
      const activeUntil = Math.min(deadline, Date.now() + ${activeWaitMs});
      while (Date.now() < activeUntil && !nameMatches(activeNow())) await sleep(120);
      const activeMatched = nameMatches(activeNow());
      if (!activeMatched) {
        return {
          ok: false, stage: 'open', reason: 'conversation-not-active', status: 'nothing-sent',
          activeMatched, url: urlNow(), bodyHead: bodyHead(),
        };
      }
      if (!nameMatches(prevActive)) {
        const paneUntil = Math.min(deadline, Date.now() + ${SEND_PANE_WAIT_MS});
        while (Date.now() < paneUntil && paneSignature() === prevSig) await sleep(120);
        if (paneSignature() === prevSig) {
          return {
            ok: false, stage: 'pane', reason: 'pane-not-switched', status: 'nothing-sent',
            activeMatched, pane_sig: prevSig, url: urlNow(), bodyHead: bodyHead(), diagnostics: sendDiagnostics(),
          };
        }
      }

      // ---- 2. pre-flight: nothing below this point has any side effect -------
      let editor = findEditor();
      const editorUntil = Math.min(deadline, Date.now() + ${editorWaitMs});
      while (!editor && Date.now() < editorUntil) { await sleep(150); editor = findEditor(); }
      if (!editor) {
        const requiresAuth = ${LOGIN_WALL_PATTERN}.test(document.body ? document.body.innerText : '');
        return {
          ok: false, stage: 'editor', reason: requiresAuth ? 'requires-auth' : 'editor-missing',
          status: 'nothing-sent', requiresAuth, activeMatched, url: urlNow(), bodyHead: bodyHead(),
          diagnostics: sendDiagnostics(),
        };
      }
      if (!findSendButton()) {
        return {
          ok: false, stage: 'button', reason: 'button-missing', status: 'nothing-sent',
          activeMatched, url: urlNow(), bodyHead: bodyHead(),
        };
      }
      // A draft already in the box belongs to the user: appending our text and
      // clicking send would post draft+ours, and clearing it would destroy their
      // text. Refuse - nothing is typed and nothing is sent. The one exception is
      // a draft that IS this exact message (a previous attempt typed it and never
      // clicked): with replaceDraft that copy is cleared, verified empty, and only
      // then is our text typed. A different draft is never touched.
      const draftBefore = editorValue(editor);
      if (draftBefore) {
        const sameAsOurs = matchNorm(draftBefore) === textFlat;
        if (!(${replaceDraftFlag} && sameAsOurs)) {
          return {
            ok: false, stage: 'draft', reason: 'editor-has-draft', status: 'nothing-sent',
            activeMatched, draft_head: draftBefore.slice(0, 60), draft_matches_text: sameAsOurs,
            url: urlNow(),
          };
        }
        try {
          editor.focus();
          document.execCommand('selectAll');
          document.execCommand('delete');
        } catch { /* read back below: the box must prove itself empty */ }
        const draftLeft = editorValue(editor);
        if (draftLeft !== '') {
          return {
            ok: false, stage: 'draft', reason: 'draft-not-cleared', status: 'nothing-sent',
            activeMatched, draft_head: draftLeft.slice(0, 60), url: urlNow(),
          };
        }
      }

      // ---- 3. before-state: "new" is exact, not "differs from the top id" ----
      const beforeIds = new Set(messageRows().map(messageIdOf));
      const beforeTop = messageRows();
      const beforeTopId = beforeTop.length ? messageIdOf(beforeTop[0]) : '';
      const retryBefore = retryMarkerCount();

      // ---- 4. focus ----------------------------------------------------------
      if (!focusEditor(editor)) {
        return {
          ok: false, stage: 'focus', reason: 'editor-not-focused', status: 'nothing-sent',
          activeMatched, url: urlNow(), bodyHead: bodyHead(),
        };
      }

      // ---- 5. type through the Slate model ----------------------------------
      let inserted = false;
      try { inserted = document.execCommand('insertText', false, text); } catch { inserted = false; }

      // ---- 6. wait for Slate to commit the text (the button turns red) ------
      const insertUntil = Math.min(deadline, Date.now() + ${insertWaitMs});
      while (Date.now() < insertUntil && !buttonEnabled(findSendButton())) await sleep(100);
      const committed = buttonEnabled(findSendButton());
      if (!committed) {
        // The model never took the text, so nothing was sent. Clear what we typed
        // and prove the box is empty again instead of leaving a draft behind.
        try {
          editor.focus();
          document.execCommand('selectAll');
          document.execCommand('delete');
        } catch { /* the result below is read back regardless */ }
        return {
          ok: false, stage: 'insert', reason: 'input-not-committed', status: 'nothing-sent',
          activeMatched, inserted, cleared: editorValue(editor) === '',
          editor_head: editorValue(editor).slice(0, 60), url: urlNow(), bodyHead: bodyHead(),
        };
      }

      // ---- 7/8. click once, then prove a new row with our text -------------
      ${buildSendVerifyScanSnippet()}
      // The verdict rule lives in exactly one place: this is the same function the
      // offline unit test calls, embedded as source so the test proves shipped logic.
      const decideOutcome = ${decideSendOutcome.toString()};

      // One verification window, measured from the FIRST click. Two measured facts
      // make the window the part that matters: a live group pushes our row off the top
      // within seconds, and a slow client renders it late. Both turned a delivered
      // message into "unknown" - and "unknown" is what invites a duplicate send.
      const verifyWindowMs = Math.max(4000, Math.min(${verifyMs}, 15000));
      const pollSend = async (stopAt) => {
        let s = scan();
        while (Date.now() < stopAt && !s.mineId) {
          await sleep(${SEND_VERIFY_POLL_MS});
          s = scan();
        }
        return s;
      };

      let clicks = 0;
      // The send control is an <svg class="messageMsgInputpublishBtn e2e-send-msg-btn">:
      // SVGElement has no .click(), so calling it throws instead of clicking. Mirror
      // the conversation-row click: the same five events, same centre-of-rect coords,
      // so Douyin's React onClick sees a real-looking pointer. A false return or a
      // cancelled event is recorded, never assumed to have landed.
      const fireSendClick = (btn) => {
        if (!btn) return { mode: 'missing', prevented: false };
        const rect = btn.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2),
          button: 0,
        };
        if (typeof btn.click === 'function') {
          btn.click();
          return { mode: 'html-click', prevented: false };
        }
        const events = {};
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
          .forEach((type) => { events[type] = btn.dispatchEvent(new MouseEvent(type, init)) === false; });
        return { mode: 'events', prevented: events.click === true, events };
      };
      const sendButton = findSendButton();
      if (!sendButton) {
        return {
          ok: false, stage: 'button', reason: 'button-missing', status: 'nothing-sent',
          activeMatched, url: urlNow(), bodyHead: bodyHead(),
        };
      }
      let clickInfo = fireSendClick(sendButton);
      clicks += 1;
      const firstClickAt = Date.now();
      // Where polling stops: the 15s window, but never past this flow's own budget
      // (budgetMs + 2s grace, itself under COMMAND_BUDGET_MS 25s and far below the
      // 60s kill), with a 4s floor so even a click made late sees its own result.
      const verifyStopAt = Math.min(
        firstClickAt + verifyWindowMs,
        Math.max(startedAt + ${budgetMs} + 2000, firstClickAt + 4000),
        startedAt + ${COMMAND_BUDGET_MS},
      );
      let state = await pollSend(Math.min(verifyStopAt, firstClickAt + ${clickVerifyMs}));
      // The fallback click covers the case where a synthetic .click() is swallowed by
      // the svg handler. It is only allowed while the editor STILL holds exactly our
      // text AND the button is STILL enabled: a send that went through clears the
      // editor, so this guard is what stops a slow render becoming a duplicate.
      // Polling then continues to the end of the window whatever happened - an empty
      // editor with no row yet is the "very probably sent" case, not the moment to
      // stop looking.
      if (!state.mineId) {
        const stillOurs = matchNorm(editorValue(editor)) === textFlat;
        const fallbackButton = findSendButton();
        if (stillOurs && buttonEnabled(fallbackButton) && verifyStopAt - Date.now() > 1500) {
          clickInfo = fireSendClick(fallbackButton);
          clicks += 1;
        }
        state = await pollSend(verifyStopAt);
      }
      const outcome = decideOutcome(state, { retryBefore });

      // More than one fresh row with our text: this call delivered twice. Say so
      // loudly and stop - the caller must not "fix" it with another send.
      if (outcome.verdict === 'duplicated') {
        return {
          ok: false, stage: 'verify', reason: 'duplicated-send', status: 'duplicated',
          duplicated: true, activeMatched, clicks, duplicates: outcome.duplicates,
          message_ids: outcome.message_ids, click_mode: clickInfo.mode,
          editor_head: state.editorValue.slice(0, 60), elapsed_ms: Date.now() - startedAt,
          url: urlNow(),
        };
      }

      if (outcome.verdict === 'failed') {
        return {
          ok: false, stage: 'verify', reason: 'send-failed', status: 'failed', activeMatched,
          clicks, message_id: outcome.message_id, retry: outcome.retry,
          retry_before: retryBefore, click_mode: clickInfo.mode,
          elapsed_ms: Date.now() - startedAt, url: urlNow(),
        };
      }

      if (outcome.verdict === 'sent') {
        return {
          ok: true,
          status: 'sent',
          message_id: outcome.message_id,
          // 1 = newest row. The position is REPORTED, never required: a row at
          // position 2 or 3 is a delivered message, not an unknown one.
          matched_position: outcome.matched_position,
          clicks,
          editor_cleared: outcome.editor_cleared,
          elapsed_ms: Date.now() - startedAt,
        };
      }

      // Nothing matched inside the window. Still never "failed": the click happened.
      return {
        ok: false,
        stage: 'verify',
        reason: outcome.reason,
        status: 'unknown',
        // editorValue === '' means the page consumed the click, so the message very
        // probably posted and only the row has not rendered. Calling that a plain
        // "unknown, feel free to retry" is how duplicates happen.
        likely_sent: outcome.likely_sent,
        editor_cleared: state.editorValue === '',
        activeMatched,
        clicks,
        click_mode: clickInfo.mode,
        click_prevented: clickInfo.prevented,
        fresh_rows: state.fresh,
        retry: state.retry,
        retry_before: retryBefore,
        top_id: state.topId,
        before_top_id: beforeTopId,
        editor_head: state.editorValue.slice(0, 60),
        elapsed_ms: Date.now() - startedAt,
        url: urlNow(),
        bodyHead: bodyHead(),
      };
    })()
  `;
}

// ── Video comments (read-only) ───────────────────────────────────────────────
// The comment list endpoint is signed by the page's own mssdk hook (`msToken` /
// `a_bogus`), so every request MUST be issued from inside a logged-in
// www.douyin.com page through `page.evaluate`'s `fetch`. A request that does not
// go through that hook answers HTTP 200 with an EMPTY body, which reads exactly
// like "this video has no comments" — so an empty body is always an error here.
export const COMMENT_DEFAULT_LIMIT = 50;
export const COMMENT_MAX_LIMIT = 500;
export const COMMENT_PAGE_SIZE = 50;
export const COMMENT_MAX_PAGES = 50;
export const COMMENT_PAGE_GAP_MS = 200;
export const COMMENT_BUDGET_MS = 45000;
export const COMMENT_SIGN_HINT = '签名未补齐，确认页面已登录且停在 douyin.com 域内';
export const DOUYIN_WEB_ORIGIN = 'https://www.douyin.com';
export const COMMENT_LIST_PATH = '/aweme/v1/web/comment/list/';
export const AWEME_DETAIL_PATH = '/aweme/v1/web/aweme/detail/';

export function buildDouyinVideoUrl(awemeId) {
    return `${DOUYIN_WEB_ORIGIN}/video/${awemeId}`;
}

export function buildCommentListUrl(awemeId, cursor, count) {
    const params = new URLSearchParams({
        aweme_id: String(awemeId),
        count: String(count),
        cursor: String(cursor),
        aid: '6383',
    });
    return `${DOUYIN_WEB_ORIGIN}${COMMENT_LIST_PATH}?${params.toString()}`;
}

export function buildAwemeDetailUrl(awemeId) {
    const params = new URLSearchParams({ aweme_id: String(awemeId), aid: '6383' });
    return `${DOUYIN_WEB_ORIGIN}${AWEME_DETAIL_PATH}?${params.toString()}`;
}

/**
 * In-page fetch wrapper shared by both endpoints.
 *
 * Returns the HTTP status and the body length so the caller can tell an empty
 * body (unsigned request) apart from a real JSON answer, and never lets a
 * thrown fetch escape as an untyped rejection.
 */
function inPageFetchSnippet(url, timeoutMs) {
    const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
    return `
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${timeout});
      let res;
      let text;
      try {
        res = await fetch(${JSON.stringify(url)}, {
          method: 'GET',
          credentials: 'include',
          headers: { referer: 'https://www.douyin.com/' },
          signal: controller.signal,
        });
        text = await res.text();
      } catch (error) {
        clearTimeout(timer);
        return { ok: false, st: 0, ln: 0, head: '', err: String(error && error.message || error) };
      }
      clearTimeout(timer);
      const base = { ok: res.ok, st: res.status, ln: text.length, head: text.slice(0, 200) };
      if (!text.trim()) return base;`;
}

/**
 * One comments page. The payload is trimmed in the page so a 50-comment page
 * does not ship its full avatar/URL blob across the bridge; the key names here
 * are deliberately NOT output column names, so the delivered rows are built in
 * Node where the column contract lives.
 */
export function buildCommentPageEvaluate(awemeId, cursor, count, timeoutMs = 15000) {
    const url = buildCommentListUrl(awemeId, cursor, count);
    return `(async () => {${inPageFetchSnippet(url, timeoutMs)}
      let data;
      try { data = JSON.parse(text); } catch (error) {
        return Object.assign(base, { bad: true, msg: String(error && error.message || error) });
      }
      const list = Array.isArray(data.comments) ? data.comments : [];
      const rows = list.map((c) => {
        const subs = Array.isArray(c.reply_comment) ? c.reply_comment : [];
        return {
          id: String(c.cid || ''),
          txt: String(c.text || ''),
          at: Number(c.create_time) || 0,
          nLike: Number(c.digg_count) || 0,
          nReply: Number(c.reply_comment_total) || 0,
          ipLbl: String(c.ip_label || ''),
          aDigged: c.is_author_digged === true,
          stick: Number(c.stick_position) || 0,
          nick: String((c.user && c.user.nickname) || ''),
          subs: subs.map((s) => ({
            nick: String((s && s.user && s.user.nickname) || ''),
            txt: String((s && s.text) || ''),
          })),
        };
      });
      return Object.assign(base, {
        code: Number(data.status_code),
        msg: String(data.status_msg || ''),
        tot: Number(data.total) || 0,
        cur: Number(data.cursor) || 0,
        more: data.has_more,
        n: rows.length,
        rows,
      });
    })()`;
}

/**
 * Video existence + description probe.
 *
 * The comments endpoint answers `status_code: 0, total: 0, comments: null` for
 * BOTH "this video has no comments" and "this id does not exist", so existence
 * has to be settled through the detail endpoint before an empty list is reported
 * as a legitimate result.
 */
export function buildAwemeProbeEvaluate(awemeId, timeoutMs = 15000) {
    const url = buildAwemeDetailUrl(awemeId);
    return `(async () => {${inPageFetchSnippet(url, timeoutMs)}
      let data;
      try { data = JSON.parse(text); } catch (error) {
        return Object.assign(base, { bad: true, msg: String(error && error.message || error) });
      }
      const d = data && data.aweme_detail;
      const stats = (d && d.statistics) || {};
      return Object.assign(base, {
        code: Number(data.status_code),
        msg: String(data.status_msg || ''),
        found: !!(d && d.aweme_id),
        idv: String((d && d.aweme_id) || ''),
        desc: String((d && d.desc) || ''),
        cmtCnt: Number(stats.comment_count) || 0,
      });
    })()`;
}

// ── Comment reply (write) ────────────────────────────────────────────────────
// Measured on douyin.com/note/7717139893512926629 (2026-12). The comment box is a
// Draft.js contenteditable — NOT the Slate editor group-send writes to — and the
// two accept text completely differently:
//   1. document.execCommand('insertText') does reach Draft's model, but on this
//      build Chrome also performs its own native insert, so ONE call can land the
//      text twice ("PROBE-A1PROBE-A1"). The desync is worse than the duplicate: a
//      later execCommand('delete') returns false and does nothing, and the whole
//      note/detail subtree unmounts seconds later.
//   2. A synthetic 'beforeinput' InputEvent is ignored (no insert, not prevented).
//   3. A synthetic 'paste' ClipboardEvent is preventDefault'ed but inserts nothing.
//   4. page.insertText() — CDP Input.insertText — inserts exactly one copy and
//      leaves the model consistent. It is the only accepted way to type here.
// So: type through page.insertText only, read the box back, and refuse to click
// submit unless the text matches EXACTLY (a duplicate is a send of wrong text).
export const COMMENT_EDITOR_SELECTOR = 'div.public-DraftEditor-content[contenteditable="true"]';
export const COMMENT_INPUT_CONTAINER_SELECTOR = '[class*="comment-input-container"]';
export const COMMENT_CHIP_SELECTOR = 'div.YpWMCop5';
export const COMMENT_SEND_SELECTOR = 'div.oWdMk9B9 span.wchsYBpK';
export const COMMENT_SEND_ANY_SELECTOR = '[class*="commentInput-right-ct"] span.wchsYBpK';
export const COMMENT_LIST_SELECTOR = '[data-e2e="comment-list"]';
export const COMMENT_ITEM_SELECTOR = '[data-e2e="comment-item"]';
export const COMMENT_ICON_SELECTOR = '[data-e2e="feed-comment-icon"]';
export const COMMENT_REPLY_BUTTON_SELECTOR = 'div.LJU9cDNW';
export const COMMENT_REPLY_INNER_SELECTOR = 'div.tFq3uJx3';
export const COMMENT_NICK_SELECTOR = 'a.ALink-a';
export const COMMENT_BODY_SELECTOR = 'div.FduGc_lz';
export const COMMENT_REPLY_BOX_SELECTOR = 'div.replyContainer';
/**
 * The only "this button can be pressed" marker. There is no disabled attribute in
 * either state: empty = display:none + 0x0 + class exactly "wchsYBpK"; non-empty =
 * display:block + 36x36 + an extra class ("wchsYBpK jfGCpJo0").
 */
export const COMMENT_SEND_ENABLED_CLASS = 'jfGCpJo0';
export const COMMENT_MAX_TEXT = 500;
export const COMMENT_WAIT_MS = 2000;
export const COMMENT_EDITOR_WAIT_MS = 2500;
export const COMMENT_VERIFY_MS = 8000;
export const COMMENT_VERIFY_POLL_MS = 300;
export const COMMENT_RATE_LIMIT_RE = /评论过于频繁|操作过于频繁|说话太快|稍后再试|发送失败/;

/** Text as it must be compared: no zero-width padding, whitespace folded. */
export function normalizeCommentText(value) {
    return String(value == null ? '' : value)
        .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Validate the reply text once, before the browser is touched at all. */
export function normalizeCommentReplyText(value) {
    const text = typeof value === 'string' ? value : String(value ?? '');
    if (!normalizeCommentText(text)) {
        throw new ArgumentError('douyin comment-reply requires a non-empty reply text');
    }
    if (text.length > COMMENT_MAX_TEXT) {
        throw new ArgumentError(
            `douyin comment-reply text is ${text.length} chars, over the ${COMMENT_MAX_TEXT} limit`,
        );
    }
    // A newline is silently truncated to the first line by the argv path, so a
    // multi-line reply would be sent as a different message than the caller wrote.
    if (/[\r\n]/.test(text)) {
        throw new ArgumentError('douyin comment-reply text must be a single line (no CR/LF)');
    }
    return text;
}

/** Accept a bare aweme id or a douyin video/note URL; reject everything else. */
export function resolveAwemeId(value) {
    const raw = String(value == null ? '' : value).trim();
    if (/^\d{6,25}$/.test(raw)) return raw;
    const m = raw.match(/(?:\/video\/|\/note\/|\/share\/video\/|\/share\/note\/)(\d{6,25})/);
    if (m) return m[1];
    throw new ArgumentError(
        `douyin comment-reply could not read an aweme id from "${raw}" - pass the numeric id or a douyin /video/<id> or /note/<id> URL`,
    );
}

export function normalizeCid(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!/^\d{6,25}$/.test(raw)) {
        throw new ArgumentError(
            `douyin comment-reply needs a numeric cid (got "${raw}") - take the cid column from "opencli douyin comments"`,
        );
    }
    return raw;
}

/** Shared in-page snippets: visibility, 7-event pointer click, text normalizer. */
function commentProbeSnippet() {
    return `
      const norm = (s) => String(s == null ? '' : s).replace(/[\\u200b\\u200c\\u200d\\ufeff]/g, '').replace(/\\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
      const vis = (el) => !!el && el.getBoundingClientRect().width > 0;
      const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
      const fire = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const init = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1,
          clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) };
        const types = ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
        for (const type of types) {
          const ev = type.indexOf('pointer') === 0 ? new PointerEvent(type, init) : new MouseEvent(type, init);
          el.dispatchEvent(ev);
        }
        return true;
      };`;
}

/**
 * Resolve one cid through the comments endpoint: the DOM carries no cid at all,
 * so the caller's cid has to be turned into (nickname, text) before any element
 * can be matched. Sub-reply cids are looked for inside reply_comment previews.
 */
export function buildCommentTargetResolveEvaluate(awemeId, cid, options = {}) {
    const maxPages = Math.max(1, Math.min(COMMENT_MAX_PAGES, Number(options.maxPages) || 10));
    const timeoutMs = Math.max(3000, Number(options.timeoutMs) || 15000);
    return `(async () => {${commentProbeSnippet()}
      const want = ${JSON.stringify(String(cid))};
      const aweme = ${JSON.stringify(String(awemeId))};
      const maxPages = ${maxPages};
      const until = Date.now() + ${timeoutMs};
      let cursor = 0;
      let page = 0;
      let total = null;
      let scanned = 0;
      let bad = 0;
      let lastCode = null;
      while (page < maxPages && Date.now() < until) {
        page += 1;
        let text = '';
        try {
          const res = await fetch('/aweme/v1/web/comment/list/?aweme_id=' + encodeURIComponent(aweme)
            + '&count=${COMMENT_PAGE_SIZE}&cursor=' + cursor + '&aid=6383',
            { credentials: 'include', headers: { referer: 'https://www.douyin.com/' } });
          text = await res.text();
        } catch (error) {
          return { ok: false, reason: 'fetch-threw', msg: String((error && error.message) || error) };
        }
        // The page's own mssdk hook signs these calls; an empty body or a non-zero
        // status is a SIGNATURE failure, never "this video has no comments".
        if (!text) {
          bad += 1;
          if (bad >= 2) return { ok: false, reason: 'signed-fetch-failed' };
          await sleep(200);
          continue;
        }
        let data;
        try { data = JSON.parse(text); } catch (error) {
          bad += 1;
          if (bad >= 2) return { ok: false, reason: 'bad-json' };
          await sleep(200);
          continue;
        }
        lastCode = Number(data.status_code);
        if (lastCode !== 0) {
          bad += 1;
          if (bad >= 2) return { ok: false, reason: 'status-code', code: lastCode, msg: String(data.status_msg || '') };
          await sleep(200);
          continue;
        }
        total = data.total == null ? total : Number(data.total);
        const list = Array.isArray(data.comments) ? data.comments : [];
        for (const c of list) {
          scanned += 1;
          const parentCid = String(c.cid || '');
          if (parentCid === want) {
            return { ok: true, found: true, is_sub: false, cid: parentCid, text: String(c.text || ''),
              norm: norm(c.text), nick: String((c.user && c.user.nickname) || ''), parent_cid: '', parent_nick: '', page, total };
          }
          const subs = Array.isArray(c.reply_comment) ? c.reply_comment : [];
          for (const s of subs) {
            if (String((s && s.cid) || '') !== want) continue;
            return { ok: true, found: true, is_sub: true, cid: want, text: String(s.text || ''),
              norm: norm(s.text), nick: String((s.user && s.user.nickname) || ''),
              parent_cid: parentCid, parent_nick: String((c.user && c.user.nickname) || ''), page, total };
          }
        }
        if (!data.has_more) break;
        const next = Number(data.cursor);
        if (!Number.isFinite(next) || next === cursor) break;
        cursor = next;
        await sleep(${COMMENT_PAGE_GAP_MS});
      }
      return { ok: true, found: false, scanned, pages: page, total, last_code: lastCode };
    })()`;
}

/** Open the comment panel (synthetic click is enough for this one control). */
export function buildCommentOpenPanelEvaluate(waitMs = 1600) {
    return `(async () => {${commentProbeSnippet()}
      let lists = [...document.querySelectorAll('${COMMENT_LIST_SELECTOR}')].filter(vis);
      let clicked = false;
      if (!lists.length) {
        const icon = document.querySelector('${COMMENT_ICON_SELECTOR}');
        if (icon) {
          clicked = fire(icon);
          for (let i = 0; i < 14; i += 1) {
            await sleep(150);
            lists = [...document.querySelectorAll('${COMMENT_LIST_SELECTOR}')].filter(vis);
            if (lists.length) break;
          }
        }
      }
      return { ok: lists.length > 0, lists: lists.length, clicked,
        items: document.querySelectorAll('${COMMENT_ITEM_SELECTOR}').length,
        body_head: norm(document.body.innerText).slice(0, 80) };
    })()`;
}

/**
 * Locate the target comment in the DOM and mark it. There is no cid on the node,
 * so the match is nickname + body, and a sub-reply target is restricted to items
 * inside a .replyContainer (the same text can exist at both levels).
 */
export function buildCommentLocateEvaluate(nick, text, isSub) {
    return `(() => {${commentProbeSnippet()}
      const wantNick = norm(${JSON.stringify(String(nick || ''))});
      const wantText = norm(${JSON.stringify(String(text || ''))});
      const wantSub = ${isSub === true ? 'true' : 'false'};
      const items = [...document.querySelectorAll('${COMMENT_ITEM_SELECTOR}')].filter(vis);
      const rows = items.map((el) => {
        const anchor = el.querySelector('${COMMENT_NICK_SELECTOR}');
        const bodyEl = el.querySelector('${COMMENT_BODY_SELECTOR}');
        return { el, nick: norm(anchor && anchor.textContent), body: norm(bodyEl && bodyEl.textContent),
          sub: !!el.closest('${COMMENT_REPLY_BOX_SELECTOR}') };
      });
      const textHits = rows.filter((r) => r.body === wantText);
      const pool = textHits.length ? textHits : rows.filter((r) => wantText && r.body.indexOf(wantText) >= 0);
      if (!pool.length) {
        return { ok: false, reason: 'comment-not-in-dom', items: items.length, want_text: wantText, want_nick: wantNick };
      }
      const level = pool.filter((r) => r.sub === wantSub);
      const finalists = level.length ? level : pool;
      const nickHits = wantNick ? finalists.filter((r) => r.nick === wantNick) : finalists;
      const chosen = (nickHits.length ? nickHits : finalists)[0];
      const replyButton = chosen.el.querySelector('${COMMENT_REPLY_BUTTON_SELECTOR}');
      if (!replyButton) {
        return { ok: false, reason: 'reply-button-missing', items: items.length };
      }
      chosen.el.setAttribute('data-cr-target', '1');
      replyButton.setAttribute('data-cr-reply', '1');
      const inner = replyButton.querySelector('${COMMENT_REPLY_INNER_SELECTOR}') || replyButton;
      inner.setAttribute('data-cr-reply-inner', '1');
      const replyBox = chosen.el.querySelector('${COMMENT_REPLY_BOX_SELECTOR}');
      return { ok: true, marked: true, nick: chosen.nick, body: chosen.body, matched_exactly: chosen.body === wantText,
        nick_matched: wantNick ? chosen.nick === wantNick : null, in_reply: chosen.sub,
        reply_count: replyBox ? replyBox.querySelectorAll('${COMMENT_ITEM_SELECTOR}').length : 0,
        total_items: items.length, rect: box(inner) };
    })()`;
}

/** One read of everything the reply flow needs: chip, editor, send button, counts. */
export function buildCommentReplyStateEvaluate() {
    return `(() => {${commentProbeSnippet()}
      const container = document.querySelector('${COMMENT_INPUT_CONTAINER_SELECTOR}');
      const chip = container ? container.querySelector('${COMMENT_CHIP_SELECTOR}') : null;
      const editor = document.querySelector('${COMMENT_EDITOR_SELECTOR}');
      const btn = document.querySelector('${COMMENT_SEND_SELECTOR}') || document.querySelector('${COMMENT_SEND_ANY_SELECTOR}');
      const editable = editor ? editor.textContent : null;
      const target = document.querySelector('[data-cr-target="1"]');
      const replyBox = target ? target.querySelector('${COMMENT_REPLY_BOX_SELECTOR}') : null;
      let button = { found: false };
      if (btn) {
        const cs = getComputedStyle(btn);
        const r = btn.getBoundingClientRect();
        button = {
          found: true,
          display: cs.display,
          visibility: cs.visibility,
          opacity: cs.opacity,
          pointer_events: cs.pointerEvents,
          w: Math.round(r.width),
          h: Math.round(r.height),
          cls: String(btn.className),
          enabled_class: String(btn.className).indexOf('${COMMENT_SEND_ENABLED_CLASS}') >= 0,
          aria_disabled: btn.getAttribute('aria-disabled'),
          disabled_attr: btn.hasAttribute('disabled'),
          // Mirrors the one rule the page itself uses to mean "pressable".
          usable: cs.display !== 'none' && r.width > 0,
          rect: box(btn),
        };
      }
      const placeholder = document.querySelector('div._x9Gwl7G');
      return {
        ok: true,
        chip: chip ? { found: true, text: norm(chip.textContent) } : { found: false, text: '' },
        editor: editor ? { found: true, text: editable, norm: norm(editable), len: (editable || '').length,
          empty: norm(editable) === '', rect: box(editor) } : { found: false },
        button,
        placeholder: placeholder ? box(placeholder) : null,
        target: { found: !!target, reply_count: replyBox ? replyBox.querySelectorAll('${COMMENT_ITEM_SELECTOR}').length : 0 },
        total_items: document.querySelectorAll('${COMMENT_ITEM_SELECTOR}').length,
        rate_limited: ${COMMENT_RATE_LIMIT_RE}.test(document.body.innerText),
        body_head: norm(document.body.innerText).slice(0, 80),
      };
    })()`;
}

/**
 * Fallback only: type via execCommand. Measured to duplicate on this Draft build,
 * so the caller verifies and refuses; it exists so a runtime without
 * page.insertText still fails with a real diagnosis instead of "cannot type".
 */
export function buildCommentInsertFallbackEvaluate(text) {
    return `(() => {${commentProbeSnippet()}
      const editor = document.querySelector('${COMMENT_EDITOR_SELECTOR}');
      if (!editor) return { ok: false, reason: 'no-editor' };
      const want = ${JSON.stringify(String(text))};
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      let exec = false;
      try { exec = document.execCommand('insertText', false, want); } catch (error) { exec = false; }
      const read = editor.textContent || '';
      return { ok: true, exec, text: read, norm: norm(read), exact: norm(read) === norm(want), len: read.length };
    })()`;
}

/** Clear whatever is in the box and prove it empty. Never clicks send. */
export function buildCommentClearDraftEvaluate() {
    return `(() => {${commentProbeSnippet()}
      const editor = document.querySelector('${COMMENT_EDITOR_SELECTOR}');
      if (!editor) return { ok: true, editor: false, text: '', norm: '', empty: true };
      editor.focus();
      try { document.execCommand('selectAll'); document.execCommand('delete'); } catch (error) { /* read back below */ }
      const read = editor.textContent || '';
      return { ok: true, editor: true, text: read, norm: norm(read), empty: norm(read) === '' };
    })()`;
}

/** Mark the send control so a trusted click can target it (and report its rect). */
export function buildCommentMarkSendEvaluate() {
    return `(() => {${commentProbeSnippet()}
      const btn = document.querySelector('${COMMENT_SEND_SELECTOR}') || document.querySelector('${COMMENT_SEND_ANY_SELECTOR}');
      if (!btn) return { ok: false, reason: 'send-missing' };
      btn.setAttribute('data-cr-send', '1');
      const inner = btn.querySelector('svg') || btn;
      inner.setAttribute('data-cr-send-inner', '1');
      const r = btn.getBoundingClientRect();
      return { ok: true, cls: String(btn.className), display: getComputedStyle(btn).display,
        usable: getComputedStyle(btn).display !== 'none' && r.width > 0, rect: box(btn) };
    })()`;
}

/** Mark the reply-chip close control (trusted clicks only - it ignores synthetic). */
export function buildCommentMarkChipCloseEvaluate() {
    return `(() => {${commentProbeSnippet()}
      const container = document.querySelector('${COMMENT_INPUT_CONTAINER_SELECTOR}');
      const chip = container ? container.querySelector('${COMMENT_CHIP_SELECTOR}') : null;
      if (!chip) return { ok: false, reason: 'no-chip' };
      const svg = chip.querySelector('svg');
      if (!svg) return { ok: false, reason: 'no-chip-close' };
      svg.setAttribute('data-cr-chip-close', '1');
      return { ok: true, chip_text: norm(chip.textContent), rect: box(svg) };
    })()`;
}

/** New replies under the target's .replyContainer, matched by text. */
export function buildCommentReplyVerifyEvaluate(expectedText, beforeCount) {
    return `(() => {${commentProbeSnippet()}
      const target = document.querySelector('[data-cr-target="1"]');
      if (!target) return { ok: false, reason: 'target-lost', navigated: true };
      const replyBox = target.querySelector('${COMMENT_REPLY_BOX_SELECTOR}');
      const items = replyBox ? [...replyBox.querySelectorAll('${COMMENT_ITEM_SELECTOR}')] : [];
      const want = norm(${JSON.stringify(String(expectedText))});
      const texts = items.map((el) => {
        const bodyEl = el.querySelector('${COMMENT_BODY_SELECTOR}');
        return norm(bodyEl && bodyEl.textContent);
      });
      return { ok: true, count: items.length, before: ${Number(beforeCount) || 0},
        grew: items.length > ${Number(beforeCount) || 0},
        matched: texts.some((t) => t === want),
        rate_limited: ${COMMENT_RATE_LIMIT_RE}.test(document.body.innerText),
        heads: texts.slice(0, 3) };
    })()`;
}

/**
 * Locate the target comment, scrolling the (virtualised) comment list until it
 * mounts. Measured: a 310-comment video mounts ~4-10 items at a time, so a target
 * deep in the list is simply absent from the DOM until the list is scrolled.
 * Scrolls forward from the current position, then gives up with the reason.
 */
export function buildCommentLocateScrollEvaluate(nick, text, isSub, options = {}) {
    const steps = Math.max(0, Math.min(30, Number(options.steps) || 8));
    const waitMs = Math.max(150, Number(options.waitMs) || 350);
    return `(async () => {${commentProbeSnippet()}
      const wantNick = norm(${JSON.stringify(String(nick || ''))});
      const wantText = norm(${JSON.stringify(String(text || ''))});
      const wantSub = ${isSub === true ? 'true' : 'false'};
      const match = () => {
        const items = [...document.querySelectorAll('${COMMENT_ITEM_SELECTOR}')].filter(vis);
        const rows = items.map((el) => {
          const anchor = el.querySelector('${COMMENT_NICK_SELECTOR}');
          const bodyEl = el.querySelector('${COMMENT_BODY_SELECTOR}');
          return { el, nick: norm(anchor && anchor.textContent), body: norm(bodyEl && bodyEl.textContent),
            sub: !!el.closest('${COMMENT_REPLY_BOX_SELECTOR}') };
        });
        const textHits = rows.filter((r) => r.body === wantText);
        const pool = textHits.length ? textHits : rows.filter((r) => wantText && r.body.indexOf(wantText) >= 0);
        if (!pool.length) return { ok: false, reason: 'comment-not-in-dom', items: items.length };
        const level = pool.filter((r) => r.sub === wantSub);
        const finalists = level.length ? level : pool;
        const nickHits = wantNick ? finalists.filter((r) => r.nick === wantNick) : finalists;
        const chosen = (nickHits.length ? nickHits : finalists)[0];
        const replyButton = chosen.el.querySelector('${COMMENT_REPLY_BUTTON_SELECTOR}');
        if (!replyButton) return { ok: false, reason: 'reply-button-missing', items: items.length };
        chosen.el.setAttribute('data-cr-target', '1');
        replyButton.setAttribute('data-cr-reply', '1');
        const inner = replyButton.querySelector('${COMMENT_REPLY_INNER_SELECTOR}') || replyButton;
        inner.setAttribute('data-cr-reply-inner', '1');
        chosen.el.scrollIntoView({ block: 'center' });
        const replyBox = chosen.el.querySelector('${COMMENT_REPLY_BOX_SELECTOR}');
        return { ok: true, marked: true, nick: chosen.nick, body: chosen.body,
          matched_exactly: chosen.body === wantText,
          nick_matched: wantNick ? chosen.nick === wantNick : null, in_reply: chosen.sub,
          reply_count: replyBox ? replyBox.querySelectorAll('${COMMENT_ITEM_SELECTOR}').length : 0,
          total_items: items.length, rect: box(inner) };
      };
      let result = match();
      if (result.ok) return Object.assign(result, { scrolls: 0 });
      const list = [...document.querySelectorAll('${COMMENT_LIST_SELECTOR}')].filter(vis)[0];
      if (!list) return Object.assign(result, { scrolls: 0, reason: 'no-comment-list' });
      // Start from the top so a previous attempt cannot hide the target above us.
      list.scrollTop = 0;
      await sleep(120);
      result = match();
      if (result.ok) return Object.assign(result, { scrolls: 0 });
      let scrolls = 0;
      const stepPx = Math.max(120, Math.round(list.clientHeight * 0.85));
      while (scrolls < ${steps}) {
        scrolls += 1;
        list.scrollTop = list.scrollTop + stepPx;
        await sleep(${waitMs});
        result = match();
        if (result.ok) return Object.assign(result, { scrolls });
        if (list.scrollTop + list.clientHeight >= list.scrollHeight - 2) break;
      }
      return Object.assign(result, { scrolls, reached_end: list.scrollTop + list.clientHeight >= list.scrollHeight - 2,
        mounted: document.querySelectorAll('${COMMENT_ITEM_SELECTOR}').length });
    })()`;
}
