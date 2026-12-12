// Text and numeric-argument validation (pure functions from src/douyin/im.js).
//
// Every assertion here is offline: no browser, no login, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ArgumentError } from '@jackwener/opencli/errors';
import {
    MAX_SEND_CHARS,
    cleanConversationName,
    memberScrollPassesFor,
    normalizeCommentReplyText,
    normalizeCommentText,
    normalizeLimit,
    normalizeSendText,
    splitInboxBudget,
} from '../src/douyin/im.js';

/** Assert `fn` throws an ArgumentError (exit 2) whose message matches `pattern`. */
function expectArgumentError(fn, pattern) {
    let caught = null;
    assert.throws(fn, (err) => {
        caught = err;
        return err instanceof ArgumentError;
    });
    assert.equal(caught.code, 'ARGUMENT');
    assert.equal(caught.exitCode, 2, 'usage errors must map to exit code 2');
    if (pattern) assert.match(caught.message, pattern);
    return caught;
}

test('normalizeSendText: ordinary text is returned unchanged', () => {
    assert.equal(normalizeSendText('hello 世界'), 'hello 世界');
    assert.equal(normalizeSendText('  padded  '), '  padded  ');
    assert.equal(normalizeSendText('line1\nline2'), 'line1\nline2');
});

test('normalizeSendText: empty, whitespace and zero-width-only text is rejected', () => {
    expectArgumentError(() => normalizeSendText(''), /non-empty message text/);
    expectArgumentError(() => normalizeSendText('   \n\t '), /non-empty message text/);
    // A message made only of zero-width chars renders as an empty bubble, and
    // String.prototype.trim() does not remove them - hence the dedicated guard.
    expectArgumentError(() => normalizeSendText('\u200b\u200c\u200d\ufeff'), /non-empty message text/);
    expectArgumentError(() => normalizeSendText(' \u200b \u200b '), /non-empty message text/);
});

test('normalizeSendText: the 500-char cap is enforced at the boundary', () => {
    const atLimit = 'x'.repeat(MAX_SEND_CHARS);
    assert.equal(normalizeSendText(atLimit), atLimit);

    const overLimit = 'x'.repeat(MAX_SEND_CHARS + 1);
    expectArgumentError(() => normalizeSendText(overLimit), /over the 500 limit/);
    assert.throws(() => normalizeSendText(overLimit), /501 chars/);
});

test('normalizeSendText: length is raw JS string length, so an emoji counts 2', () => {
    // Documented in the source: this makes the cap stricter than a code-point count.
    assert.equal('😀'.repeat(250).length, 500);
    assert.doesNotThrow(() => normalizeSendText('😀'.repeat(250)));
    expectArgumentError(() => normalizeSendText('😀'.repeat(251)));
});

test('normalizeLimit: empty input falls back to the default (never an error)', () => {
    assert.equal(normalizeLimit(''), 20);
    assert.equal(normalizeLimit(undefined), 20);
    assert.equal(normalizeLimit(null), 20);
    assert.equal(normalizeLimit('   '), 20);
});

test('normalizeLimit: integers in range pass through and are returned as numbers', () => {
    assert.equal(normalizeLimit('5'), 5);
    assert.equal(normalizeLimit(5), 5);
    assert.equal(normalizeLimit(' 100 '), 100);
    assert.equal(normalizeLimit('150', 20, 200), 150);
    assert.equal(typeof normalizeLimit('5'), 'number');
});

test('normalizeLimit: zero, over-max, fractional, negative and non-numeric all throw', () => {
    expectArgumentError(() => normalizeLimit('0'), /integer between 1 and 100/);
    expectArgumentError(() => normalizeLimit('101'), /integer between 1 and 100/);
    expectArgumentError(() => normalizeLimit('1.5'), /integer between 1 and 100/);
    expectArgumentError(() => normalizeLimit('-1'), /integer between 1 and 100/);
    expectArgumentError(() => normalizeLimit('abc'), /integer between 1 and 100/);
    expectArgumentError(() => normalizeLimit('1e3'), /integer between 1 and 100/);
    expectArgumentError(() => normalizeLimit('150'), /integer between 1 and 100/);
});

test('normalizeLimit: the label and the custom max both reach the error message', () => {
    const err = expectArgumentError(() => normalizeLimit('501', 50, 500, 'member limit'), /member limit/);
    assert.match(err.message, /between 1 and 500/);
});

test('cleanConversationName: unread badges are stripped out of conversation names', () => {
    assert.equal(cleanConversationName('群名（2）'), '群名');
    assert.equal(cleanConversationName('群名(2)'), '群名');
    assert.equal(cleanConversationName('A (12) B'), 'A B');
    assert.equal(cleanConversationName('（99）工作群'), '工作群');
    // Whitespace is folded, and a paren group that is not a badge must survive.
    assert.equal(cleanConversationName('  多  空格 '), '多 空格');
    assert.equal(cleanConversationName('Team (ops)'), 'Team (ops)');
    assert.equal(cleanConversationName(''), '');
    assert.equal(cleanConversationName(null), '');
});

test('memberScrollPassesFor: pass count stays inside the documented 4..12 window', () => {
    assert.equal(memberScrollPassesFor(0), 9, '0 falls back to the default 50 target');
    assert.equal(memberScrollPassesFor(1), 4);
    assert.equal(memberScrollPassesFor(500), 12);
    for (const limit of [1, 8, 16, 40, 79, 80, 200, 500]) {
        const passes = memberScrollPassesFor(limit);
        assert.ok(passes >= 4 && passes <= 12, `${limit} -> ${passes} out of range`);
    }
});

test('splitInboxBudget: the paint/scroll split never exceeds the hard budget', () => {
    assert.deepEqual(splitInboxBudget(10000), { paint: 2500, scroll: 2700, hard: 10000 });
    assert.deepEqual(splitInboxBudget(0), { paint: 0, scroll: 0, hard: 0 });
    for (const budget of [0, 500, 2500, 10000, 25000]) {
        const split = splitInboxBudget(budget);
        assert.ok(split.paint + split.scroll <= split.hard, `${budget}: split exceeds the budget`);
        assert.ok(split.paint >= 0 && split.scroll >= 0 && split.hard >= 0);
    }
});

test('normalizeCommentText: zero-width padding is removed and whitespace folded', () => {
    assert.equal(normalizeCommentText(' a\u200b  b\nc '), 'a b c');
    assert.equal(normalizeCommentText('\u200b'), '');
    assert.equal(normalizeCommentText(null), '');
});

test('normalizeCommentReplyText: empty, over-long and multi-line replies are rejected', () => {
    assert.equal(normalizeCommentReplyText('收到'), '收到');
    expectArgumentError(() => normalizeCommentReplyText('  '), /non-empty reply text/);
    expectArgumentError(() => normalizeCommentReplyText('x'.repeat(501)), /over the 500 limit/);
    // A CR/LF is silently truncated to the first line on the argv path, so a
    // multi-line reply would be sent as a different message than the caller wrote.
    expectArgumentError(() => normalizeCommentReplyText('a\nb'), /single line/);
    expectArgumentError(() => normalizeCommentReplyText('a\r\nb'), /single line/);
});
