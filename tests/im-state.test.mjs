// Message-history merging and target resolution — the two pieces of state logic the
// scroll/extract flow depends on. Pure functions, no page needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeOlderMessages } from '../src/douyin/messages.js';
import { decideSendOutcome, resolveConversationRow } from '../src/douyin/im.js';

/** Inbox rows are positional: [name, last_message, time, unread, type]. */
const CONVERSATIONS = [
    ['群A（2）', 'hi', '2026-12-12 20:00', '2', 'group'],
    ['张三', 'yo', '2026-12-12 19:00', '', 'direct'],
    ['数字群', '1', '2026-12-12 18:00', '', 'group'],
];

test('mergeOlderMessages: the overlapping head is dropped, older rows are prepended', () => {
    const previous = [['a', '1', 't'], ['b', '2', 't']];
    // Scrolling up extends the top and drops rows off the bottom.
    const next = [['z', '0', 't'], ['a', '1', 't']];
    assert.deepEqual(mergeOlderMessages(previous, next), [
        ['z', '0', 't'],
        ['a', '1', 't'],
        ['b', '2', 't'],
    ]);
});

test('mergeOlderMessages: no shared window keeps every new row, oldest first', () => {
    const merged = mergeOlderMessages([['a', '1', 't']], [['c', '3', 't'], ['d', '4', 't']]);
    assert.deepEqual(merged, [['c', '3', 't'], ['d', '4', 't'], ['a', '1', 't']]);
});

test('mergeOlderMessages: two genuinely identical messages are preserved, not deduped', () => {
    const row = ['same', 'text', 't'];
    assert.deepEqual(mergeOlderMessages([row, row], [row, row]), [row, row]);
});

test('mergeOlderMessages: identical snapshots and empty sides are no-ops', () => {
    const only = [['a', '1', 't']];
    assert.deepEqual(mergeOlderMessages(only, only), only);
    assert.deepEqual(mergeOlderMessages([], only), only);
    assert.deepEqual(mergeOlderMessages(only, []), only);
    assert.deepEqual(mergeOlderMessages([], []), []);
});

test('resolveConversationRow: a name matches after the unread badge is stripped', () => {
    assert.deepEqual(resolveConversationRow(CONVERSATIONS, '群A', 'douyin messages'), {
        rowIndex: 0,
        name: '群A（2）',
        row: CONVERSATIONS[0],
    });
});

test('resolveConversationRow: exact match wins over substring, otherwise substring', () => {
    assert.equal(resolveConversationRow(CONVERSATIONS, '张三', 'douyin messages').rowIndex, 1);
    assert.equal(resolveConversationRow(CONVERSATIONS, '张', 'douyin messages').rowIndex, 1);
    // Case-insensitive on the cleaned name.
    assert.equal(resolveConversationRow([['WeChat Group']], 'wechat', 'douyin messages').rowIndex, 0);
});

test('resolveConversationRow: a numeric target falls back to the 1-based index', () => {
    assert.equal(resolveConversationRow(CONVERSATIONS, '1', 'douyin messages').rowIndex, 0);
    assert.equal(resolveConversationRow(CONVERSATIONS, '3', 'douyin messages').rowIndex, 2);
    // A conversation whose name IS the number is still addressable by name first.
    assert.equal(resolveConversationRow(CONVERSATIONS, '数字群', 'douyin messages').rowIndex, 2);
});

test('resolveConversationRow: an empty target is a usage error', () => {
    assert.throws(
        () => resolveConversationRow(CONVERSATIONS, '   ', 'douyin messages'),
        (err) => err.code === 'ARGUMENT' && err.exitCode === 2,
    );
});

test('decideSendOutcome: two fresh rows with our text is a duplicate, never a retry', () => {
    assert.deepEqual(
        decideSendOutcome({ mineCount: 2, mineId: '9', mineIds: ['9', '10'], mineRetry: false, retry: 0, fresh: 2, editorValue: '' }),
        { verdict: 'duplicated', reason: 'duplicated-send', duplicates: 2, message_ids: ['9', '10'] },
    );
});

test('decideSendOutcome: our own row with the retry marker is a definite failure', () => {
    assert.deepEqual(
        decideSendOutcome({ mineCount: 1, mineId: '9', mineRetry: true, retry: 1, fresh: 1, editorValue: '' }),
        { verdict: 'failed', reason: 'send-failed', message_id: '9', retry: 1 },
    );
});

test('decideSendOutcome: a mounted row of ours is "sent" with a 1-based position', () => {
    assert.deepEqual(
        decideSendOutcome({ mineCount: 1, mineId: '9', mineRetry: false, retry: 0, fresh: 1, editorValue: '', minePosition: 2 }),
        { verdict: 'sent', message_id: '9', matched_position: 3, editor_cleared: true },
    );
});

test('decideSendOutcome: a NEW retry marker without our row is a failure', () => {
    assert.deepEqual(
        decideSendOutcome(
            { mineCount: 0, mineId: '', mineRetry: false, retry: 3, fresh: 0, editorValue: 'draft' },
            { retryBefore: 1 },
        ),
        { verdict: 'failed', reason: 'send-failed', message_id: '', retry: 3, retry_before: 1 },
    );
});

test('decideSendOutcome: no evidence is "unknown", and an empty editor hints likely_sent', () => {
    // 'unknown' must never be read as "failed": the caller is told to look first.
    assert.equal(
        decideSendOutcome({ mineCount: 0, mineId: '', mineRetry: false, retry: 0, fresh: 2, editorValue: 'draft' }).verdict,
        'unknown',
    );
    assert.deepEqual(
        decideSendOutcome({ mineCount: 0, mineId: '', mineRetry: false, retry: 0, fresh: 2, editorValue: 'draft' }),
        { verdict: 'unknown', reason: 'unverified-after-new-rows', likely_sent: false },
    );
    assert.deepEqual(
        decideSendOutcome({ mineCount: 0, mineId: '', mineRetry: false, retry: 0, fresh: 0, editorValue: '' }),
        { verdict: 'unknown', reason: 'unverified-no-new-message', likely_sent: true },
    );
});
