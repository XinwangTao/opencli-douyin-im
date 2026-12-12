// Signature / domain / payload classification (src/douyin/comments.js).
//
// These are the predicates that decide whether an empty body means "signed out"
// (retry once) or "no comments" (a valid, empty result). They are pure and offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AuthRequiredError,
    CommandExecutionError,
} from '@jackwener/opencli/errors';
import {
    describePageEnv,
    isDouyinHost,
    isPageReady,
    isSignReady,
    isUnsignedPayload,
    readPayload,
} from '../src/douyin/comments.js';

test('isDouyinHost: only real douyin hosts pass, about:blank does not', () => {
    assert.equal(isDouyinHost('www.douyin.com'), true);
    assert.equal(isDouyinHost('douyin.com'), true);
    assert.equal(isDouyinHost('v.douyin.com'), true);
    assert.equal(isDouyinHost('m.douyin.com'), true);
    assert.equal(isDouyinHost('iesdouyin.com'), true);
    assert.equal(isDouyinHost('www.iesdouyin.com'), true);
    assert.equal(isDouyinHost('WWW.DOUYIN.COM'), true);
    assert.equal(isDouyinHost('.www.douyin.com'), true);

    assert.equal(isDouyinHost('about:blank'), false);
    assert.equal(isDouyinHost('evildouyin.com'), false);
    assert.equal(isDouyinHost('douyin.com.evil.example'), false);
    assert.equal(isDouyinHost(''), false);
    assert.equal(isDouyinHost(null), false);
    assert.equal(isDouyinHost(undefined), false);
});

test('isSignReady: complete document + hooked fetch is the only ready state', () => {
    assert.equal(isSignReady({ hook: true, readyState: 'complete' }), true);
    assert.equal(isSignReady({ hook: false, readyState: 'complete' }), false);
    assert.equal(isSignReady({ hook: true, readyState: 'loading' }), false);
    assert.equal(isSignReady({ hook: true, readyState: 'complete', error: 'boom' }), false);
    assert.equal(isSignReady(null), false);
    assert.equal(isSignReady(undefined), false);
});

test('isUnsignedPayload: an empty body (HTTP 200) is the unsigned signature trap', () => {
    assert.equal(isUnsignedPayload({ ln: 0, st: 200 }), true);
    // Empty body wins over the status code: HTTP 500 with no body is still "unsigned".
    assert.equal(isUnsignedPayload({ ln: 0, st: 500 }), true);
});

test('isUnsignedPayload: a signed-but-rejected answer is retryable', () => {
    assert.equal(isUnsignedPayload({ ok: true, code: 8, msg: 'rate limited' }), true);
    assert.equal(isUnsignedPayload({ ok: true, code: 10001 }), true);
});

test('isUnsignedPayload: valid JSON is NOT unsigned (regression lock)', () => {
    // Regression: this exact shape used to be reported as "签名未补齐", which made a
    // truly empty comment list indistinguishable from a broken request. `ln === 0`
    // is the discriminator; a non-zero body length never counts as unsigned.
    const valid = { ok: true, code: 0, st: 200, ln: 412, head: '{"status_code":0,"comments":[]}' };
    assert.equal(isUnsignedPayload(valid), false);

    const validEmpty = { ok: true, code: 0, st: 200, ln: 42, head: '{"status_code":0,"total":0,"comments":null}' };
    assert.equal(isUnsignedPayload(validEmpty), false);

    // A transport failure and a non-JSON body are different problems: never retried.
    assert.equal(isUnsignedPayload({ err: 'Failed to fetch', st: 0 }), false);
    assert.equal(isUnsignedPayload({ bad: 'html', st: 200, ln: 900 }), false);
    assert.equal(isUnsignedPayload(null), false);
    assert.equal(isUnsignedPayload([]), false);
    assert.equal(isUnsignedPayload('string'), false);
});

test('readPayload: valid JSON comes back as the payload, not as an error', () => {
    const payload = { ok: true, code: 0, st: 200, ln: 412, comments: [] };
    assert.equal(readPayload(payload, '评论列表'), payload);
    assert.equal(readPayload(payload, '评论列表').comments.length, 0);
});

test('readPayload: an empty body is an error, never a zero-comment result', () => {
    let caught = null;
    assert.throws(() => readPayload({ ln: 0, st: 200 }, '评论列表'), (err) => {
        caught = err;
        return err instanceof CommandExecutionError;
    });
    assert.equal(caught.exitCode, 1);
    assert.match(caught.message, /空 body/);
    assert.match(caught.message, /不是「没有数据」/);
});

test('readPayload: a login-flavoured status_code becomes AuthRequiredError (exit 77)', () => {
    let caught = null;
    assert.throws(
        () => readPayload({ ok: true, code: 8, st: 200, msg: '请先登录' }, '评论列表'),
        (err) => {
            caught = err;
            return err instanceof AuthRequiredError;
        },
    );
    assert.equal(caught.exitCode, 77);
    assert.equal(caught.code, 'AUTH_REQUIRED');
});

test('readPayload: other status codes stay CommandExecutionError (exit 1)', () => {
    assert.throws(
        () => readPayload({ ok: true, code: 10001, st: 200, msg: 'unexpected' }, '评论列表'),
        (err) => err instanceof CommandExecutionError && err.exitCode === 1,
    );
    assert.throws(
        () => readPayload({ bad: 'html', st: 200, head: '<!DOCTYPE html>' }, '评论列表'),
        (err) => err instanceof CommandExecutionError && /不是 JSON/.test(err.message),
    );
});

test('isPageReady: needs a loaded douyin document with actual body content', () => {
    const ready = { host: 'www.douyin.com', readyState: 'complete', bodyText: 120, bodyChildren: 4, error: '' };
    assert.equal(isPageReady(ready), true);
    assert.equal(isPageReady({ ...ready, host: 'about:blank' }), false);
    assert.equal(isPageReady({ ...ready, readyState: 'loading' }), false);
    assert.equal(isPageReady({ ...ready, bodyText: 0, bodyChildren: 0 }), false);
    assert.equal(isPageReady({ ...ready, error: 'evaluate failed' }), false);
    assert.equal(isPageReady(null), false);
});

test('describePageEnv: names the domain that was actually loaded', () => {
    assert.equal(describePageEnv({ host: 'www.douyin.com', readyState: 'complete' }), '页面域 www.douyin.com，readyState complete');
    assert.equal(describePageEnv({ error: 'boom' }), '页面探测失败（boom），上一次域 unknown，readyState unknown');
    assert.equal(describePageEnv(null), '');
});
