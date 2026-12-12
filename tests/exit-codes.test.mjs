// Error -> exit-code mapping.
//
// The adapters never call process.exit(); they throw typed errors from
// @jackwener/opencli/errors and the CLI maps `err.exitCode` to the process status.
// These tests pin that mapping at the point where the adapters produce the error,
// plus one real CLI run to prove the number actually reaches the shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    ArgumentError,
    AuthRequiredError,
    CommandExecutionError,
    EmptyResultError,
    EXIT_CODES,
} from '@jackwener/opencli/errors';
import { normalizeLimit, normalizeSendText, resolveConversationRow } from '../src/douyin/im.js';
import { parseTarget, readPayload } from '../src/douyin/comments.js';
import { repoPath, REPO_ROOT } from './_helpers.mjs';

test('EXIT_CODES: the documented contract (usage 2 / empty 66 / auth 77)', () => {
    assert.equal(EXIT_CODES.SUCCESS, 0);
    assert.equal(EXIT_CODES.USAGE_ERROR, 2);
    assert.equal(EXIT_CODES.EMPTY_RESULT, 66);
    assert.equal(EXIT_CODES.NOPERM, 77);
    assert.equal(new ArgumentError('x').exitCode, 2);
    assert.equal(new EmptyResultError('douyin messages').exitCode, 66);
    assert.equal(new AuthRequiredError('www.douyin.com').exitCode, 77);
    assert.equal(new CommandExecutionError('x').exitCode, 1);
});

test('argument errors from the adapters carry exit 2', () => {
    for (const call of [
        () => normalizeSendText(''),
        () => normalizeLimit('0'),
        () => normalizeLimit('1.5'),
        () => parseTarget('https://example.com/video/1'),
    ]) {
        assert.throws(call, (err) => err instanceof ArgumentError && err.exitCode === 2);
    }
});

test('an unmatched conversation is an empty result (66), not a usage error', () => {
    const conversations = [['群A', 'hi', '2026-12-12 20:00', '', 'group']];
    assert.throws(
        () => resolveConversationRow(conversations, '不存在的群', 'douyin messages'),
        (err) => err instanceof EmptyResultError && err.exitCode === 66,
    );
});

test('an out-of-range inbox index is a usage error (2), not an empty result', () => {
    const conversations = [['群A', 'hi', '2026-12-12 20:00', '', 'group']];
    assert.throws(
        () => resolveConversationRow(conversations, '7', 'douyin messages'),
        (err) => err instanceof ArgumentError && err.exitCode === 2 && /out of range/.test(err.message),
    );
});

test('a missing login surfaces as exit 77 through readPayload', () => {
    assert.throws(
        () => readPayload({ ok: true, code: 8, msg: '请先登录' }, '评论列表'),
        (err) => err instanceof AuthRequiredError && err.exitCode === 77,
    );
});

test('node tools/archive.mjs with an unknown subcommand exits 2', () => {
    const result = spawnSync(process.execPath, [repoPath('tools', 'archive.mjs'), 'definitely-not-a-command'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 2, 'usage errors must exit with 2');
    assert.match(result.stderr, /未知子命令/);
});
