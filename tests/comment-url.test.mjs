// Comment-target URL parsing (src/douyin/comments.js) — pure string work only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ArgumentError } from '@jackwener/opencli/errors';
import { formatShanghaiTime, idFromUrl, parseTarget } from '../src/douyin/comments.js';

function expectArgumentError(fn, pattern) {
    let caught = null;
    assert.throws(fn, (err) => {
        caught = err;
        return err instanceof ArgumentError;
    });
    assert.equal(caught.exitCode, 2);
    if (pattern) assert.match(caught.message, pattern);
    return caught;
}

test('parseTarget: /video/<id> and /note/<id> both yield the bare id', () => {
    assert.deepEqual(parseTarget('https://www.douyin.com/video/123'), { id: '123', shortUrl: '' });
    assert.deepEqual(parseTarget('https://www.douyin.com/note/456'), { id: '456', shortUrl: '' });
    assert.deepEqual(parseTarget('https://douyin.com/video/123/'), { id: '123', shortUrl: '' });
    assert.deepEqual(parseTarget('https://www.iesdouyin.com/share/video/789'), { id: '789', shortUrl: '' });
});

test('parseTarget: a modal_id query parameter is accepted as the id', () => {
    assert.deepEqual(
        parseTarget('https://www.douyin.com/user/MS4wLjAB?modal_id=7300000000000000000'),
        { id: '7300000000000000000', shortUrl: '' },
    );
    // The path wins over modal_id when both are present.
    assert.deepEqual(
        parseTarget('https://www.douyin.com/video/111?modal_id=222'),
        { id: '111', shortUrl: '' },
    );
});

test('parseTarget: a bare numeric target is already an id', () => {
    assert.deepEqual(parseTarget('123456789'), { id: '123456789', shortUrl: '' });
    assert.deepEqual(parseTarget('  123  '), { id: '123', shortUrl: '' });
});

test('parseTarget: v.douyin.com short links take the short-link branch', () => {
    assert.deepEqual(parseTarget('https://v.douyin.com/abcDEF/'), {
        id: '',
        shortUrl: 'https://v.douyin.com/abcDEF/',
    });
    assert.deepEqual(parseTarget('https://v.douyin.com/abcDEF'), {
        id: '',
        shortUrl: 'https://v.douyin.com/abcDEF',
    });
});

test('parseTarget: non-douyin, non-https, ported and unparsable targets throw', () => {
    expectArgumentError(() => parseTarget('https://example.com/video/123'), /只接受 HTTPS 抖音链接/);
    expectArgumentError(() => parseTarget('http://www.douyin.com/video/123'), /只接受 HTTPS 抖音链接/);
    expectArgumentError(() => parseTarget('https://www.douyin.com:8443/video/123'), /只接受 HTTPS 抖音链接/);
    expectArgumentError(() => parseTarget('https://douyin.com.evil.example/video/123'), /只接受 HTTPS 抖音链接/);
    expectArgumentError(() => parseTarget('not a url at all'), /没法解析目标/);
    expectArgumentError(() => parseTarget(''), /需要 <视频ID/);
    expectArgumentError(() => parseTarget('   '), /需要 <视频ID/);
    // A douyin page that simply carries no video id.
    expectArgumentError(() => parseTarget('https://www.douyin.com/user/MS4wLjAB'), /链接里没有视频 ID/);
    expectArgumentError(() => parseTarget('https://www.douyin.com/video/abc'), /链接里没有视频 ID/);
});

test('idFromUrl: reads the id out of a URL the browser landed on', () => {
    assert.equal(idFromUrl('https://www.douyin.com/video/999'), '999');
    assert.equal(idFromUrl('https://www.douyin.com/note/888'), '888');
    assert.equal(idFromUrl('https://www.douyin.com/user/x?modal_id=42'), '42');
    assert.equal(idFromUrl('https://www.douyin.com/user/x?modal_id=abc'), '');
});

test('idFromUrl: never throws, and answers empty for anything it cannot read', () => {
    assert.equal(idFromUrl('https://example.com/video/999'), '');
    assert.equal(idFromUrl('https://v.douyin.com/abcDEF'), '');
    assert.equal(idFromUrl('about:blank'), '');
    assert.equal(idFromUrl(''), '');
    assert.equal(idFromUrl(null), '');
    assert.equal(idFromUrl('123'), '');
});

test('formatShanghaiTime: timestamps are rendered in Asia/Shanghai, not Tokyo', () => {
    // 1765540000 = 2025-12-12T11:46:40Z -> 19:46 in +08:00.
    assert.equal(formatShanghaiTime(1765540000), '2025-12-12 19:46');
    assert.equal(formatShanghaiTime(0), '');
    assert.equal(formatShanghaiTime(-1), '');
    assert.equal(formatShanghaiTime('nope'), '');
    assert.equal(formatShanghaiTime(null), '');
});
